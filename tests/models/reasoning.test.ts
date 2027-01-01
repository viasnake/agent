import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { transcriptEntries } from "../../src/sessions/transcript.js";
import {
  AssistantEntry,
  LiveDoc,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { fixture, until } from "../fixtures/support.js";

test("effort is bound to the response, inherited by forks and cleared independently after restart", async (t) => {
  let f = await fixture();
  const connection = randomUUID();
  const receipt = randomUUID();
  const seen: (string | undefined)[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(async () => {
    release();
    await f.service.close();
    await rm(f.root, { recursive: true, force: true });
  });
  await f.service.saveSettings({
    revision: 0,
    models: [{ id: connection, provider: "openai", key: "test-key" }],
    mcp: [],
    instructions: "",
    limits: { modelRequests: 5, runSeconds: 60, commandSeconds: 10 },
  });
  const create = (effort: "high" | "low") =>
    f.service.sessions.create(
      receipt,
      "effort",
      connection,
      "faux-1",

      effort,
    );
  const { id } = await create("high");
  assert.deepEqual(await create("high"), { id });
  await assert.rejects(create("low"), { statusCode: 409 });
  await assert.rejects(
    f.service.sessions.selectModel(id, connection, "gpt-4.1", "high"),
    { statusCode: 400 },
  );
  f.faux.setResponses([
    async (_context, options) => {
      seen.push(options?.reasoning);
      await gate;
      return fauxAssistantMessage("first");
    },
  ]);
  await f.service.admission.send(id, randomUUID(), "first");
  await assert.rejects(
    f.service.sessions.selectModel(id, connection, "faux-1", "low"),
    {
      statusCode: 409,
    },
  );
  release();
  await until(
    async () => (await f.service.sessions.conversation(id)).status === "idle",
  );
  const entry = (await f.service.history.view(id)).transcript.find((e) =>
    e.messages.some((m) => m.role === "assistant"),
  )!;
  const fork = await f.service.sessions.branch(
    id,
    randomUUID(),
    entry.id,
    "fork",
  );
  await f.service.close();
  f = await fixture([], { root: f.root });
  assert.equal((await f.service.sessions.conversation(id)).effort, "high");
  await f.service.sessions.selectModel(id, connection, "faux-1");
  assert.equal((await f.service.sessions.conversation(id)).effort, undefined);
  assert.equal((await f.service.sessions.conversation(fork.id)).effort, "high");
  for (const session of [id, fork.id]) {
    f.faux.setResponses([
      (_context, options) => {
        seen.push(options?.reasoning);
        return fauxAssistantMessage("done");
      },
    ]);
    await f.service.admission.send(session, randomUUID(), "next");
    await until(
      async () =>
        (await f.service.sessions.conversation(session)).status === "idle",
    );
  }
  assert.deepEqual(seen, ["high", undefined, "high"]);
});

test("reasoning projections are bounded and omit redacted blocks and provider signatures", async () => {
  const f = await fixture([
    fauxAssistantMessage([
      {
        ...fauxThinking("not-for-display"),
        redacted: true,
        thinkingSignature: "opaque-private-signature",
      },
      {
        ...fauxThinking(
          `${"x".repeat(17000)}\nAuthorization: private-token\n公開された思考テキスト`,
        ),
        thinkingSignature: "another-private-signature",
      },
      fauxText("表示する回答"),
    ]),
  ]);
  try {
    const session = await f.service.sessions.create(randomUUID(), "思考表示");
    await f.service.admission.send(session.id, randomUUID(), "確認");
    await until(
      async () =>
        (await f.service.sessions.conversation(session.id)).status === "idle",
    );
    const view = await f.service.history.view(session.id);
    const message = view.transcript
      .flatMap((entry) => entry.messages)
      .find((message) => message.role === "assistant")!;
    assert.equal(message.content, "表示する回答");
    assert.ok(message.reasoning.length <= 16000);
    assert.match(message.reasoning, /Authorization: \[REDACTED\]/);
    assert.match(message.reasoning, /公開された思考テキスト$/);
    assert.doesNotMatch(
      JSON.stringify(view),
      /not-for-display|private-token|private-signature/,
    );
  } finally {
    await f.service.close();
  }
});

test("live reasoning reaches the view while generation is still running", async () => {
  const faux = fauxProvider({
    tokensPerSecond: 40,
    models: [{ id: "faux-1", reasoning: true }],
  });
  faux.setResponses([
    fauxAssistantMessage([
      {
        ...fauxThinking("確認できた情報を整理します。".repeat(16)),
        thinkingSignature: "private-live-signature",
      },
      fauxText("確認しました。"),
    ]),
  ]);
  const f = await fixture([], { provider: faux.provider });
  try {
    const session = await f.service.sessions.create(
      randomUUID(),
      "ストリーミング",
    );
    await f.service.admission.send(session.id, randomUUID(), "確認");
    await until(async () => {
      const view = await f.service.history.view(session.id);
      if (!view.progress.reasoning) return false;
      assert.equal(view.progress.generating, true);
      assert.equal(view.conversation.status, "running");
      assert.doesNotMatch(JSON.stringify(view), /private-live-signature/);
      return true;
    });
    await until(
      async () =>
        (await f.service.sessions.conversation(session.id)).status === "idle",
    );
  } finally {
    await f.service.close();
  }
});

test("narration accompanying a live tool call is kept out of the answer preview", async () => {
  const faux = fauxProvider({
    tokensPerSecond: 200,
    models: [{ id: "faux-1" }],
  });
  const narration = "ファイルを保存します。";
  const answer = "保存しました。";
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxText(narration),
        fauxToolCall("write", { path: "note.txt", content: "x".repeat(2400) }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(answer),
  ]);
  const f = await fixture([], { provider: faux.provider });
  try {
    const session = await f.service.sessions.create(
      randomUUID(),
      "ストリーミング",
    );
    const { piId } = await f.service.sessions.conversation(session.id);
    await f.service.admission.send(session.id, randomUUID(), "メモを保存して");
    await until(async () => {
      const live = await f.service.harness.snapshot(LiveDoc, piId, ctx);
      return !!live?.generation?.message?.content.some(
        (block) => block.type === "toolCall",
      );
    });
    const during = await f.service.history.view(session.id);
    assert.equal(during.progress.generating, true);
    assert.equal(during.progress.partial, "");
    assert.equal(during.progress.note, narration);
    assert.equal(during.progress.tools[0]?.status, "preparing");
    assert.equal(during.progress.tools[0]?.name, "write");
    assert.equal(during.progress.tools[0]?.output, "");
    await until(
      async () =>
        (await f.service.sessions.conversation(session.id)).status === "idle",
    );
    const { transcript } = await f.service.history.view(session.id);
    const messages = transcript.flatMap((entry) => entry.messages);
    assert.equal(
      messages.find((message) => message.content === narration)
        ?.visibleInTranscript,
      false,
    );
    assert.equal(
      messages.find((message) => message.content === answer)
        ?.visibleInTranscript,
      true,
    );
  } finally {
    await f.service.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("operation labels expose only redacted subjects and recognized subcommands", () => {
  const msg = fauxAssistantMessage(
    [
      fauxThinking("private"),
      fauxToolCall("bash", { command: "cd app && git push origin private" }),
      fauxToolCall("bash_start", {
        command: "npm private --input confidential",
      }),
      fauxToolCall("bash", { command: "PRIVATE=hidden run" }),
      fauxToolCall("write", { path: "notes/secret.md", content: "private" }),
      fauxToolCall("edit", { path: "dir/\u202efile.txt", edits: [] }),
      fauxToolCall("mcp_test", { query: "private" }),
      fauxToolCall("web_search", { query: "private" }),
    ],
    { stopReason: "toolUse" },
  );
  const [entry] = transcriptEntries(
    randomUUID(),
    [
      {
        id: 1 as EntryRecord["id"],
        conversationId: 1 as EntryRecord["conversationId"],
        kind: AssistantEntry.kind,
        model: [msg],
      },
    ],
    {
      redact: (text) => text.replaceAll("secret", "[REDACTED]"),
      sanitize: (value) => value,
    },
    new Map([["mcp_test", "server/lookup"]]),
  );
  assert.deepEqual(
    entry!.messages[0]!.toolCalls.map((call) => call.target),
    [
      "git push",
      "npm",
      undefined,
      "notes/[REDACTED].md",
      "dir/ file.txt",
      "server/lookup",
      undefined,
    ],
  );
});
