import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { fixture, answer, call, until } from "../fixtures/support.js";

async function holdDiscovery(
  f: Awaited<ReturnType<typeof fixture>>,
  connection?: string,
) {
  const { service, runner } = f;
  const id = randomUUID();
  await service.saveSettings({
    ...service.settings.public(),
    models: connection
      ? [{ id: connection, provider: "openai", key: "fixture-key" }]
      : [],
    mcp: [
      {
        id,
        name: "fixture",
        enabled: true,
        transport: "stdio",
        command: process.execPath,
      },
    ],
  });
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const original = runner.call.bind(runner);
  let count = 0;
  runner.call = async (...args) => {
    if (args[1] !== "mcp_list") return original(...args);
    count++;
    const signal = args[3]!;
    entered.resolve(signal);
    signal.addEventListener("abort", () => release.reject(signal.reason), {
      once: true,
    });
    await release.promise;
    return { tools: [] };
  };
  return {
    entered: entered.promise,
    release: release.resolve,
    calls: () => count,
    id,
  };
}

test(
  "waiting for MCP leaves another session stoppable and deduplicates a retried send",
  { timeout: 10000 },
  async () => {
    await using f = await fixture([
      call("bash", { command: "touch started; sleep 30" }),
      answer("complete"),
    ]);
    const { service } = f;
    const { admission, sessions, lifecycle } = service;
    const first = await sessions.create(randomUUID(), "running");
    const { id } = await sessions.create(randomUUID(), "waiting");
    await admission.send(first.id, randomUUID(), "wait");
    await until(() =>
      access(join(f.root, "work/conversations", first.id, "started")).then(
        () => true,
        () => false,
      ),
    );
    const gate = await holdDiscovery(f);
    const request = randomUUID();
    const send = () => admission.send(id, request, "test");
    const pending = send();
    const signal = await gate.entered;
    const retried = send();
    try {
      await lifecycle.stop(first.id);
      assert.equal(
        (await sessions.conversation(first.id)).status,
        "interrupted",
      );
      assert.equal(signal.aborted, false);
      assert.equal(service.busy, true);
      await assert.rejects(admission.send(id, randomUUID(), "other"), /準備/);
      await assert.rejects(service.mcp.test(gate.id), /実行中/);
      await assert.rejects(
        service.files.gitReview(id, { kind: "repositories" }),
        /実行が終わり/,
      );
      await assert.rejects(service.deleteConversation(first.id), /停止/);
      assert.equal(gate.calls(), 1);
    } finally {
      gate.release();
    }
    assert.deepEqual(await Promise.all([pending, retried]), [{ id }, { id }]);
    await until(async () => !service.busy);
    assert.equal(gate.calls(), 1);
    assert.equal(f.faux.state.callCount, 2);
  },
);

test("an MCP deadline isolates the failed connection without cancelling the run", async (t) => {
  await using f = await fixture();
  const { service } = f;
  const { id } = await service.sessions.create(randomUUID(), "timeout");
  const gate = await holdDiscovery(f);
  const run = new AbortController();
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal, { times: 1 });
  const pending = service.mcp.prepare(
    id,
    service.settings.snapshot(),
    run.signal,
    performance.now() + 10000,
  );
  const signal = await gate.entered;
  timeout.abort();
  const result = await pending;
  assert.equal(signal.aborted, true);
  assert.equal(run.signal.aborted, false);
  assert.equal(result.statuses.get(gate.id)?.state, "error");
  assert.equal(result.extensions.length, 0);
  assert.equal(service.healthy(), true);
});

test("stale MCP discovery cannot admit input or publish obsolete tool status", async () => {
  await using f = await fixture([answer("done")]);
  const { service } = f;
  const { id } = await service.sessions.create(randomUUID(), "waiting");
  const gate = await holdDiscovery(f);
  const request = randomUUID();
  const send = () => service.admission.send(id, request, "test");
  const pending = send();
  await gate.entered;
  await service.saveSettings({ ...service.settings.public(), mcp: [] });
  gate.release();
  await assert.rejects(pending, /設定が変更/);
  assert.equal(service.mcp.statuses.size, 0);
  assert.equal(service.busy, false);
  assert.equal((await service.history.view(id)).transcript.length, 0);
  assert.equal(f.faux.state.callCount, 0);
  await send();
  await until(async () => !service.busy);
  assert.equal(f.faux.state.callCount, 1);
});

test(
  "stop and shutdown cancel discovery and drain the worker without admitting input",
  { timeout: 10000 },
  async () => {
    for (const closing of [false, true]) {
      await using f = await fixture();
      const { service } = f;
      const { id } = await service.sessions.create(randomUUID(), "cancel");
      const gate = await holdDiscovery(f);
      const pending = assert.rejects(
        service.admission.send(id, randomUUID(), "test"),
        /中止/,
      );
      const signal = await gate.entered;
      const original = f.runner.call.bind(f.runner);
      let cleaned = false;
      f.runner.call = async (...args) => {
        if (args[0] === id && args[1] === "cleanup") cleaned = true;
        return original(...args);
      };
      if (closing) await service.close();
      else await service.lifecycle.stop(id);
      assert.equal(signal.aborted, true);
      assert.equal(cleaned, true);
      assert.equal(service.busy, false);
      assert.equal(f.faux.state.callCount, 0);
      if (!closing)
        assert.equal((await service.history.view(id)).transcript.length, 0);
      await pending;
    }
  },
);

test("changing the selected model during MCP discovery rejects the pending admission", async () => {
  await using f = await fixture();
  const { service } = f;
  const connection = randomUUID();
  const gate = await holdDiscovery(f, connection);
  const { id } = await service.sessions.create(
    randomUUID(),
    "model",
    connection,
    "faux-1",
  );
  const pending = service.admission.send(id, randomUUID(), "test");
  await gate.entered;
  await service.sessions.selectModel(id, connection, "gpt-4.1");
  gate.release();
  await assert.rejects(pending, /セッションが変更/);
  assert.equal((await service.sessions.conversation(id)).model, "gpt-4.1");
  assert.equal(f.faux.state.callCount, 0);
});

test("an unconfirmed worker cleanup during MCP discovery closes admission", async () => {
  await using f = await fixture();
  const { service } = f;
  const { id } = await service.sessions.create(randomUUID(), "cleanup");
  const gate = await holdDiscovery(f);
  const pending = assert.rejects(
    service.admission.send(id, randomUUID(), "test"),
    /回収/,
  );
  await gate.entered;
  const original = f.runner.call.bind(f.runner);
  f.runner.call = async (...args) =>
    args[1] === "cleanup" ? { cleanup: false } : original(...args);
  await assert.rejects(service.lifecycle.stop(id), /再起動/);
  await pending;
  assert.equal(service.healthy(), false);
  assert.equal(f.faux.state.callCount, 0);
});
