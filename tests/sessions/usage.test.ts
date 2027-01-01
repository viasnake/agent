import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  BACKGROUND_CONTEXT as ctx,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  LiveDoc,
  ToolResultEntry,
  UsageDoc,
  type UsageState,
} from "@earendil-works/pi-durable";
import { conversationUsage } from "../../src/sessions/usage.js";
import { fixture, answer, until } from "../fixtures/support.js";

test("usage combines model and tool buckets without repricing recorded totals or counting reasoning twice", () => {
  const usage = {
    input: 1000,
    output: 200,
    reasoning: 50,
    cacheRead: 300,
    cacheWrite: 400,
    cacheWrite1h: 100,
    totalTokens: 1900,
    cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 0.125 },
  };
  const result = conversationUsage({
    models: { "provider/model-a": usage, "provider/model-b": usage },
    tools: { nested: usage },
  });
  assert.deepEqual(result.total, {
    input: 3000,
    output: 600,
    cacheRead: 900,
    cacheWrite: 1200,
    totalTokens: 5700,
    cost: 0.375,
  });
  assert.equal(result.models[0]!.cost, 0.125);
  assert.deepEqual(
    result.models.map((row) => row.name),
    ["provider/model-a", "provider/model-b"],
  );
  assert.equal(result.tools[0]!.name, "nested");
  const call = {
    model: "provider/model-a",
    time: 1,
    error: false,
    tokens: usage,
  };
  const mixed = conversationUsage(
    { models: { [call.model]: usage }, tools: {} },
    [],
    [call, { ...call, time: 2, inUsageDoc: true }],
  );
  assert.equal(mixed.total.totalTokens, 2 * usage.totalTokens);
  assert.equal(mixed.total.cost, 2 * usage.cost.total);
  assert.equal(conversationUsage(undefined).total.totalTokens, 0);
});

test("unknown prices propagate to totals without hiding known costs or treating no usage as unknown", () => {
  const usage = {
    input: 10,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 30,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  for (const bucket of ["models", "tools"] as const) {
    const state: UsageState = {
      models: { priced: { ...usage, cost: { ...usage.cost, total: 0.25 } } },
      tools: {},
    };
    state[bucket].unknown = usage;
    const result = conversationUsage(state);
    assert.equal(
      result[bucket].find((row) => row.name === "unknown")!.cost,
      null,
    );
    assert.equal(
      result.models.find((row) => row.name === "priced")!.cost,
      0.25,
    );
    assert.equal(result.total.cost, null);
    assert.equal(result.total.totalTokens, 60);
  }
  assert.equal(conversationUsage(undefined).total.cost, 0);
  assert.equal(
    conversationUsage({
      models: { empty: { ...usage, input: 0, output: 0, totalTokens: 0 } },
      tools: {},
    }).total.cost,
    0,
  );
  assert.equal(
    conversationUsage({
      models: {
        unknown: { ...usage, cost: { ...usage.cost, totalFromProvider: true } },
      },
      tools: {},
    }).total.cost,
    null,
  );
});

test("session usage is read-only, cumulative beyond history pages, persistent and isolated from fork ancestors", async () => {
  let f = await fixture([answer("First response"), answer("Second response")]);
  try {
    const { id } = await f.service.sessions.create(randomUUID(), "Usage");
    const empty = (await f.service.history.view(id)).usage;
    assert.equal(empty.total.totalTokens, 0);
    assert.deepEqual(empty.models, []);
    assert.equal(
      (await f.service.sessions.conversation(id)).workspaceCreated,
      false,
    );
    assert.equal(f.faux.state.callCount, 0);

    const request = randomUUID();
    await f.service.admission.send(id, request, "First input");
    await until(
      async () => (await f.service.sessions.conversation(id)).status === "idle",
    );
    const first = await f.service.history.view(id);
    assert.ok(first.usage.total.totalTokens > 0);
    assert.ok(first.usage.total.output > 0);
    assert.equal(first.usage.total.cost, null);
    await f.service.admission.send(id, request, "First input");
    assert.deepEqual((await f.service.history.view(id)).usage, first.usage);

    await f.service.admission.send(id, randomUUID(), "Second input");
    await until(
      async () => (await f.service.sessions.conversation(id)).status === "idle",
    );
    const own = (await f.service.history.view(id)).usage;
    assert.ok(own.total.totalTokens > first.usage.total.totalTokens);
    const pi = await f.service.sessions.piConversation(id);
    const stored = (await f.service.harness.snapshot(UsageDoc, pi.id, ctx))!;
    assert.equal(
      own.total.totalTokens,
      stored.models["faux/faux-1"]!.totalTokens,
    );

    // Usage must not depend on the transcript page or require reading all history.
    for (let index = 0; index < 165; index++)
      await pi.submit(
        {
          type: "write",
          entry: {
            kind: "test.history",
            model: [
              { role: "user", content: `Page ${index}`, timestamp: Date.now() },
            ],
          },
        },
        ctx,
      );
    const latest = await f.service.history.view(id);
    assert.ok(latest.cursor);
    assert.equal(latest.transcript.length, 160);
    const stream = await f.service.history.view(id, "stream");
    assert.deepEqual(stream.transcript, latest.transcript.slice(0, 40));
    assert.equal(
      latest.transcript.some((entry) =>
        entry.messages.some((message) => message.role === "assistant"),
      ),
      false,
    );
    assert.deepEqual(latest.usage, own);
    const previous = await f.service.history.page(id, latest.cursor);
    assert.deepEqual(Object.keys(previous).sort(), ["cursor", "transcript"]);
    assert.ok(previous.transcript.length);
    assert.equal(previous.cursor, null);
    const records = [...latest.transcript, ...previous.transcript];
    assert.equal(
      new Set(records.map((entry) => entry.id)).size,
      records.length,
    );
    assert.deepEqual(
      records
        .flatMap((entry) => entry.messages.map((message) => message.content))
        .filter((text) => text.startsWith("Page ")),
      Array.from({ length: 165 }, (_, index) => `Page ${164 - index}`),
    );
    assert.ok(
      previous.transcript.some((entry) =>
        entry.messages.some((message) => message.role === "assistant"),
      ),
    );
    assert.deepEqual((await f.service.history.view(id)).usage, own);
    assert.equal(
      (await f.service.history.usageStatistics({ id }, ctx)).models[0]?.calls,
      2,
    );
    assert.equal(f.faux.state.callCount, 2);

    const response = first.transcript.find((entry) =>
      entry.messages.some((message) => message.role === "assistant"),
    )!;
    const branch = await f.service.sessions.branch(
      id,
      randomUUID(),
      response.id,
      "fork",
    );
    assert.deepEqual((await f.service.history.view(branch.id)).usage, empty);
    f.faux.setResponses([answer("Branch response")]);
    await f.service.admission.send(branch.id, randomUUID(), "Branch input");
    await until(
      async () =>
        (await f.service.sessions.conversation(branch.id)).status === "idle",
    );
    const branchUsage = (await f.service.history.view(branch.id)).usage;
    assert.ok(branchUsage.total.totalTokens > 0);
    assert.deepEqual((await f.service.history.view(id)).usage, own);

    await f.service.close();
    f = await fixture([], { root: f.root });
    assert.deepEqual((await f.service.history.view(id)).usage, own);
    assert.deepEqual(
      (await f.service.history.view(branch.id)).usage,
      branchUsage,
    );
    assert.equal(f.faux.state.callCount, 0);
    await f.service.deleteConversation(id);
    assert.deepEqual(
      (await f.service.history.view(branch.id)).usage,
      branchUsage,
    );
    await assert.rejects(f.service.history.view(id), { statusCode: 404 });
  } finally {
    await f.service.close();
  }
});

function summaryProvider() {
  return fauxProvider({
    tokensPerSecond: Infinity,
    tokenSize: { min: 1024, max: 1024 },
    models: [{ id: "faux-1", contextWindow: 16384, maxTokens: 8192 }],
  });
}

test("diagnostics count each settled summary once on its model date, including a failed summary", async (t) => {
  for (const failed of [false, true]) {
    await t.test(failed ? "failed" : "completed", async () => {
      const faux = summaryProvider();
      const midnight = Date.parse("2026-01-01T15:00:00Z");
      faux.setResponses([
        fauxAssistantMessage("long answer ".repeat(3000), {
          timestamp: midnight - 1,
        }),
        fauxAssistantMessage("private summary", {
          timestamp: midnight,
          stopReason: failed ? "error" : "stop",
        }),
        fauxAssistantMessage("final", { timestamp: midnight + 86400000 }),
      ]);
      await using f = await fixture([], { provider: faux.provider });
      const { sessions, history, admission } = f.service;
      const { id } = await sessions.create(randomUUID(), "summary");
      await admission.send(id, randomUUID(), "first ".repeat(3200));
      await until(
        async () => (await sessions.conversation(id)).status === "idle",
      );
      await admission.send(id, randomUUID(), "second");
      await until(
        async () =>
          (await sessions.conversation(id)).status ===
          (failed ? "interrupted" : "idle"),
      );
      const view = await history.view(id);
      const stats = await history.usageStatistics({ id }, ctx);
      assert.equal(faux.state.callCount, failed ? 2 : 3);
      assert.equal(stats.models[0]?.calls, faux.state.callCount);
      assert.deepEqual(stats.total, view.usage.total);
      const day = {
        from: "2026-01-02",
        to: "2026-01-02",
        timezone: "Asia/Tokyo",
      };
      const summary = await history.usageStatistics(day, ctx);
      assert.equal(summary.days[0]?.modelCalls, 1);
      assert.ok(summary.total.totalTokens > 0);
      assert.equal(summary.models[0]?.errors, Number(failed));
      assert.equal(
        summary.models[0]?.lastErrorAt,
        failed ? midnight : undefined,
      );
      assert.doesNotMatch(JSON.stringify(summary), /private summary/);
      const branch = await sessions.branch(
        id,
        randomUUID(),
        view.transcript[0]!.id,
        "fork",
      );
      assert.deepEqual(
        (await history.usageStatistics({ id: branch.id }, ctx)).models,
        [],
      );
      await f.service.close();
      await using reopened = await fixture([], { root: f.root });
      assert.deepEqual(
        await reopened.service.history.usageStatistics(day, ctx),
        summary,
      );
      await reopened.service.deleteConversation(id);
      assert.deepEqual(
        (await reopened.service.history.usageStatistics(day, ctx)).models,
        [],
      );
    });
  }
});

test("diagnostics exclude a pending then cancelled summary while preserving earlier charges", async (t) => {
  const faux = summaryProvider();
  faux.setResponses([
    answer("long answer ".repeat(3000)),
    answer("first summary"),
    answer("long answer ".repeat(4500)),
    answer("second summary"),
  ]);
  await using f = await fixture([], { provider: faux.provider });
  const { sessions, history, admission, lifecycle, harness } = f.service;
  const { id } = await sessions.create(randomUUID(), "abort");
  for (const prompt of ["first ".repeat(3200), "second"]) {
    await admission.send(id, randomUUID(), prompt);
    await until(
      async () => (await sessions.conversation(id)).status === "idle",
    );
  }
  const before = await history.usageStatistics({ id }, ctx);
  assert.equal(before.models[0]?.calls, 3);

  // Hold the second summary after saving its metrics but before Pi charges it.
  let saved = false;
  const gate = Promise.withResolvers<void>();
  const reserve = lifecycle.reserve.bind(lifecycle);
  t.mock.method(
    lifecycle,
    "reserve",
    async (...args: Parameters<typeof reserve>) => {
      const record = await reserve(...args);
      if (!record) return;
      return async (message: Parameters<typeof record>[0]) => {
        await record(message);
        saved = true;
        await gate.promise;
      };
    },
  );
  try {
    await admission.send(id, randomUUID(), "third");
    await until(async () => saved);
    assert.deepEqual(await history.usageStatistics({ id }, ctx), before);
    const { piId } = await sessions.conversation(id);
    const live = await harness.snapshot(LiveDoc, piId, ctx);
    const taskId = live?.compactions?.[0]?.taskId;
    assert.ok(taskId);
    const stop = lifecycle.stop(id);
    await until(
      async () => (await harness.getTask(taskId, ctx))?.abortRequested === true,
    );
    gate.resolve();
    await stop;
  } finally {
    gate.resolve();
  }
  assert.deepEqual(await history.usageStatistics({ id }, ctx), before);
  assert.deepEqual((await history.view(id)).usage.total, before.total);
});

test("model timing averages only measured calls and uses the latest dated error", async () => {
  await using f = await fixture();
  const { id } = await f.service.sessions.create(randomUUID(), "Usage");
  const pi = await f.service.sessions.piConversation(id);
  for (const [timestamp, stopReason, durationMs] of [
    [2000, "aborted", 20],
    [4000, "stop", 15],
    [1000, "error", undefined],
    [1e20, "error", -1],
  ] as const) {
    const message = fauxAssistantMessage("", { timestamp, stopReason });
    if (durationMs !== undefined) message.durationMs = durationMs;
    await pi.submit(
      {
        type: "write",
        entry: { kind: AssistantEntry.kind, model: [message] },
      },
      ctx,
    );
  }
  const [model] = (await f.service.history.usageStatistics({ id }, ctx)).models;
  assert.ok(model);
  assert.equal(model.calls, 4);
  assert.equal(model.errors, 3);
  assert.equal(model.averageDurationMs, 17.5);
  assert.equal(model.lastErrorAt, 2000);
});

test("usage scans yield to cancellation across sessions", async () => {
  await using f = await fixture();
  for (let i = 0; i < 10; i++)
    await f.service.sessions.create(randomUUID(), "Usage");
  const controller = new AbortController();
  setImmediate(() => controller.abort());
  await assert.rejects(
    f.service.history.usageStatistics(
      { from: "2026-01-01", to: "2026-01-02", timezone: "UTC" },
      withAbortSignal(controller.signal, ctx),
    ),
    { name: "AbortError" },
  );
});

test("period statistics use local dates and count owned tool results across sessions and forks", async () => {
  const f = await fixture();
  try {
    const parent = await f.service.sessions.create(randomUUID(), "Parent");
    const pi = await f.service.sessions.piConversation(parent.id);
    async function record(
      session: typeof pi,
      toolName: string,
      timestamp: string,
      isError = false,
      durationMs?: number,
    ) {
      await session.submit(
        {
          type: "write",
          entry: {
            kind: ToolResultEntry.kind,
            model: [
              {
                role: "toolResult",
                toolCallId: randomUUID(),
                toolName,
                content: [{ type: "text", text: "Sensitive tool output" }],
                isError,
                timestamp: Date.parse(timestamp),
                ...(durationMs === undefined ? {} : { durationMs }),
              },
            ],
            data: { diagnostics: [] },
          },
        },
        ctx,
      );
    }
    await record(pi, "read", "2026-01-01T14:59:59.999Z");
    await record(pi, "bash", "2026-01-01T15:00:00.000Z", false, 0);
    await pi.submit(
      {
        type: "write",
        entry: {
          kind: "test.history",
          model: [
            {
              role: "user",
              content: "Branch here",
              timestamp: Date.parse("2026-01-01T15:01:00Z"),
            },
          ],
        },
      },
      ctx,
    );
    const cutoff = (
      await pi.entries({ order: "descending" }, 1, undefined, ctx)
    ).items[0]!.id;
    const branch = await f.service.sessions.branch(
      parent.id,
      randomUUID(),
      cutoff,
      "fork",
    );
    const fork = await f.service.sessions.piConversation(branch.id);
    await record(fork, "bash", "2026-01-02T14:59:59.999Z", true, 15);
    await record(fork, "read", "2026-01-02T15:00:00.000Z");

    const range = {
      from: "2026-01-02",
      to: "2026-01-02",
      timezone: "Asia/Tokyo",
    };
    const all = await f.service.history.usageStatistics(range, ctx);
    assert.deepEqual(all.days, [
      {
        date: "2026-01-02",
        modelCalls: 0,
        toolCalls: 2,
        toolErrors: 1,
        totalTokens: 0,
      },
    ]);
    assert.deepEqual(
      all.tools.map(({ name, calls, errors }) => ({ name, calls, errors })),
      [{ name: "bash", calls: 2, errors: 1 }],
    );
    assert.equal(all.tools[0]?.averageDurationMs, 7.5);
    assert.equal(
      all.tools[0]?.lastErrorAt,
      Date.parse("2026-01-02T14:59:59.999Z"),
    );
    assert.doesNotMatch(JSON.stringify(all), /Sensitive tool output/);
    const own = await f.service.history.usageStatistics({ id: branch.id }, ctx);
    assert.equal(own.tools[0]?.averageDurationMs, 15);
    assert.equal(own.tools[1]?.averageDurationMs, undefined);
    assert.equal(own.tools[1]?.lastErrorAt, undefined);
    assert.deepEqual(
      own.tools.map(({ name, calls }) => [name, calls]),
      [
        ["bash", 1],
        ["read", 1],
      ],
    );
    const utc = await f.service.history.usageStatistics(
      { ...range, timezone: "UTC" },
      ctx,
    );
    assert.deepEqual(
      utc.tools.map(({ name, calls }) => [name, calls]),
      [
        ["bash", 1],
        ["read", 1],
      ],
    );
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(
      (await f.service.sessions.conversation(branch.id)).workspaceCreated,
      false,
    );

    await f.service.deleteConversation(parent.id);
    assert.equal(
      (await f.service.history.usageStatistics(range, ctx)).days[0]!.toolCalls,
      1,
    );
  } finally {
    await f.service.close();
  }
});
