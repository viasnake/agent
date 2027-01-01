import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { AgentDoc, CompactionEntry } from "@earendil-works/pi-durable";
import { settingsInput } from "../../src/config/settings.js";
import { initialTitle } from "../../src/sessions/title.js";
import { fixture, until, answer } from "../fixtures/support.js";

test("a rejected admission leaves the Pi agent, session and request ID untouched", async (t) => {
  await using f = await fixture([answer("ok")]);
  const { sessions, admission, harness } = f.service;
  const { id } = await sessions.create(randomUUID());
  const pi = await sessions.piConversation(id);
  const before = await harness.snapshot(AgentDoc, pi.id, ctx);
  const request = randomUUID();
  t.mock.method(sessions, "pi", async () => pi);
  const failed = t.mock.method(pi, "admit", async () => {
    throw new Error("rejected");
  });
  await assert.rejects(admission.send(id, request, "retry"), /rejected/);
  assert.deepEqual(await harness.snapshot(AgentDoc, pi.id, ctx), before);
  assert.equal((await sessions.conversation(id)).status, "idle");
  assert.equal((await sessions.conversation(id)).title, "新しいセッション");
  assert.equal(f.service.runs.size, 0);
  failed.mock.restore();
  await admission.send(id, request, "retry");
  await until(async () => (await sessions.conversation(id)).status === "idle");
  assert.equal((await sessions.conversation(id)).requests, 1);
  assert.equal((await sessions.conversation(id)).title, "retry");
});

test("titles use the first accepted redacted instruction, never steering or a manual name", async () => {
  await using f = await fixture([answer("了解"), answer("次"), answer("完了")]);
  const { sessions, admission, history } = f.service;
  const create = randomUUID(),
    first = randomUUID();
  const { id } = await sessions.create(create);
  const text = "https://example.org/a?skip=1\n # タイトル  候補\n改行を保持";
  await admission.send(id, first, text);
  await admission.send(id, first, text);
  await until(async () => (await sessions.conversation(id)).status === "idle");
  assert.equal((await sessions.create(create)).id, id);
  assert.equal((await sessions.conversation(id)).title, "タイトル 候補");
  assert.deepEqual(
    (await history.view(id)).transcript
      .flatMap((e) => e.messages)
      .filter((m) => m.role === "user")
      .map((m) => m.content),
    [text],
  );
  await admission.send(id, randomUUID(), "別の話題");
  await until(async () => (await sessions.conversation(id)).status === "idle");
  assert.equal((await sessions.conversation(id)).title, "タイトル 候補");
  const manual = await sessions.create(randomUUID());
  await sessions.rename(manual.id, "自分で付けた名前");
  await admission.send(manual.id, randomUUID(), "最初の指示");
  await until(
    async () => (await sessions.conversation(manual.id)).status === "idle",
  );
  assert.equal(
    (await sessions.conversation(manual.id)).title,
    "自分で付けた名前",
  );
  assert.equal(f.faux.state.callCount, 3);
});

test("title limits preserve grapheme clusters and avoid URL credentials and query strings", () => {
  const family = "👨‍👩‍👧";
  assert.equal(
    initialTitle("あ".repeat(38) + family + "残り"),
    "あ".repeat(38) + family + "…",
  );
  assert.equal(
    initialTitle("https://example.org/path?private=yes"),
    "example.org",
  );
  assert.equal(initialTitle("  \n #  "), "新しいセッション");
  assert.ok(initialTitle("a" + "\u0301".repeat(500)).length <= 160);
});

test("stopping withdraws run-only input and preserves the user's queued instruction exactly once", async (t) => {
  await using f = await fixture([answer("resumed")]);
  const { sessions, harness, admission, lifecycle, history } = f.service;
  const { id } = await sessions.create(randomUUID());
  const pi = await sessions.piConversation(id);
  t.mock.method(sessions, "pi", async () => pi);
  const abort = t.mock.method(pi, "abort");
  // Queue both inputs at the same boundary, before the first dispatch.
  const paused = t.mock.method(harness, "resume", () => {});
  await admission.send(id, randomUUID(), "first");
  const request = randomUUID();
  await admission.send(id, request, "queued");
  assert.equal((await sessions.conversation(id)).title, "first");
  const reminder = await harness.commit(
    (tx) =>
      pi.admit(tx, {
        type: "input",
        content: "internal reminder",
        entry: { kind: "agent.project-followup" },
        whenBusy: "followUp",
        onAbort: "withdraw",
        requestId: randomUUID(),
      }),
    ctx,
  );
  paused.mock.restore();
  await lifecycle.stop(id);
  const { withdrawn } = (await abort.mock.calls[0]!.result)!;
  assert.deepEqual(
    withdrawn.map((item) => [item.conversationId, item.id]),
    [[pi.id, reminder]],
  );
  await admission.send(id, request, "queued");
  assert.equal(f.faux.state.callCount, 0);
  assert.deepEqual((await history.view(id)).pendingInputs, ["queued"]);
  await admission.send(id, randomUUID(), "", true);
  await until(async () => (await sessions.conversation(id)).status === "idle");
  const view = await history.view(id);
  assert.deepEqual(view.pendingInputs, []);
  const messages = view.transcript.flatMap((entry) => entry.messages);
  assert.equal(messages.filter((m) => m.content === "queued").length, 1);
  assert.equal(f.faux.state.callCount, 1);
});

function smallProvider() {
  return fauxProvider({
    tokensPerSecond: Infinity,
    tokenSize: { min: 1024, max: 1024 },
    models: [
      { id: "faux-1", contextWindow: 16384, maxTokens: 8192 },
      { id: "gpt-4.1" },
    ],
  });
}

test("Pi compacts a small model's context and regeneration anchors to the original input", async () => {
  const faux = smallProvider();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let summaryLimit: number | undefined;
  let generationLimit: number | undefined;
  faux.setResponses([
    (_, options) => {
      generationLimit = options?.maxTokens;
      return fauxAssistantMessage("long answer ".repeat(3000));
    },
    async (_, options) => {
      summaryLimit = options?.maxTokens;
      await gate;
      return fauxAssistantMessage("internal summary");
    },
    answer("final response"),
  ]);
  await using f = await fixture([], { provider: faux.provider });
  const { sessions, history, admission, memory } = f.service;
  const { id } = await sessions.create(randomUUID(), "compact");
  const pi = await sessions.piConversation(id);
  await admission.send(id, randomUUID(), "first ".repeat(3200));
  await until(async () => (await sessions.conversation(id)).status === "idle");
  await admission.send(id, randomUUID(), "original input");
  try {
    await until(async () => summaryLimit !== undefined);
    assert.equal((await history.view(id)).progress.compacting, true);
    assert.equal(generationLimit, 4096);
    assert.equal(summaryLimit, Math.floor(0.8 * generationLimit));
  } finally {
    release();
  }
  await until(async () => (await sessions.conversation(id)).status === "idle");
  const view = await history.view(id);
  assert.equal(view.progress.compacting, false);
  assert.equal((await sessions.conversation(id)).requests, 2);
  const entries = (await pi.entries({ order: "ascending" }, 40, undefined, ctx))
    .items;
  const summary = entries.find(CompactionEntry.is)!;
  const input = entries.find((e) =>
    e.model?.some((m) => m.content === "original input"),
  )!;
  const response = view.transcript.find((e) =>
    e.messages.some((m) => m.content === "final response"),
  )!;
  assert.ok(input.id < summary.id && summary.id < response.id);
  assert.match(
    JSON.stringify((await pi.context(ctx)).messages),
    /internal summary/,
  );
  assert.doesNotMatch(JSON.stringify(view.transcript), /internal summary/);
  assert.equal((await memory.latestInput(id)).entryId, input.id);
  const branch = await sessions.branch(
    id,
    randomUUID(),
    response.id,
    "regenerate",
  );
  assert.equal((await sessions.conversation(branch.id)).forkEntry, input.id);
});

test("a failed summary interrupts safely and switching to a larger model restores Pi defaults", async () => {
  const faux = smallProvider();
  faux.setResponses([
    answer("long answer ".repeat(3000)),
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "private details",
    }),
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "private details",
    }),
    answer("recovered"),
  ]);
  await using f = await fixture([], { provider: faux.provider });
  const { settings, sessions, admission, harness } = f.service;
  const connection = randomUUID();
  const { schemaVersion: _, hostId: __, ...snapshot } = settings.snapshot();
  await f.service.saveSettings(
    settingsInput.parse({
      ...snapshot,
      models: [{ id: connection, provider: "openai", key: "fixture-secret" }],
    }),
  );
  const { id } = await sessions.create(
    randomUUID(),
    "recovery",
    connection,
    "faux-1",
  );
  const pi = await sessions.piConversation(id);
  await admission.send(id, randomUUID(), "first ".repeat(3200));
  await until(async () => (await sessions.conversation(id)).status === "idle");
  await admission.send(id, randomUUID(), "second");
  await until(
    async () => (await sessions.conversation(id)).status === "interrupted",
  );
  const stopped = await sessions.conversation(id);
  assert.match(stopped.detail, /履歴を要約/);
  assert.doesNotMatch(stopped.detail, /private details/);
  assert.equal(stopped.requests, 1);
  await sessions.selectModel(id, connection, "gpt-4.1");
  // The provider returns the same error for a normal generation.
  await admission.send(id, randomUUID(), "", true);
  await until(
    async () => (await sessions.conversation(id)).status === "interrupted",
  );
  assert.equal(
    (await sessions.conversation(id)).detail,
    "応答を取得できませんでした",
  );
  await admission.send(id, randomUUID(), "", true);
  await until(async () => (await sessions.conversation(id)).status === "idle");
  assert.equal(
    (await harness.snapshot(AgentDoc, pi.id, ctx))?.compaction,
    undefined,
  );
  assert.equal(faux.state.callCount, 4);
});

test("titles are redacted before clipping", async () => {
  await using f = await fixture([answer("ok")]);
  const { sessions, admission } = f.service;
  const { id } = await sessions.create(randomUUID());
  await admission.send(
    id,
    randomUUID(),
    "確認 Cookie: " + "private".repeat(20),
  );
  await until(async () => (await sessions.conversation(id)).status === "idle");
  assert.ok((await sessions.conversation(id)).title.endsWith("[REDACTED]"));
});

test("a missing model does not consume the first instruction or name the session", async () => {
  await using f = await fixture([], { noModel: true });
  const { sessions, admission, history } = f.service;
  const { id } = await sessions.create(randomUUID());
  await assert.rejects(admission.send(id, randomUUID(), "送信前"), /モデル/);
  const view = await history.view(id);
  assert.equal(view.modelConfigured, false);
  assert.equal(view.conversation.title, "新しいセッション");
  assert.equal(view.transcript.length, 0);
});
