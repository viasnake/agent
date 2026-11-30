import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { fixture, until } from "./support.js";

test("Auto and manual requests use the bound model's effort and clear it on reselection", async (t) => {
  const connectionId = randomUUID();
  const fallback = "gpt-5-mini";
  const rule = { id: randomUUID(), model: "gpt-5", condition: "analysis" };
  const plain = "gpt-4.1";
  const faux = fauxProvider({
    tokensPerSecond: Infinity,
    models: [
      { id: rule.model, reasoning: true },
      { id: fallback, reasoning: true },
      { id: plain },
    ],
  });
  const f = await fixture([], {
    provider: faux.provider,
    classifyRoute: async (_config, text) =>
      text === rule.condition ? rule.id : undefined,
  });
  t.after(() => f.service.close());
  const connection = {
    id: connectionId,
    provider: "openai",
    key: "fixture-api-key",
    efforts: { [rule.model]: "high", [fallback]: "low" },
  };
  const settings = {
    defaultModel: connectionId,
    models: [connection],
    autoModel: {
      connectionId,
      fallback,
      rules: [rule],
      accountId: "a".repeat(32),
      token: "test-classifier-token",
    },
    mcp: [],
    instructions: "",
    limits: { modelRequests: 10, runSeconds: 60, commandSeconds: 10 },
  };
  await f.service.saveSettings({ revision: 0, ...settings });
  const { id } = await f.service.create(randomUUID(), "effort", "auto", "auto");
  const requests: [string, string | undefined][] = [];
  const send = async (message: string) => {
    faux.setResponses([
      (_context, options, _state, model) => {
        requests.push([model.id, options?.reasoning]);
        return fauxAssistantMessage("done");
      },
    ]);
    await f.service.send(id, randomUUID(), message);
    await until(
      async () => (await f.service.conversation(id)).status === "idle",
    );
  };
  await send(rule.condition);
  await send("use fallback");
  await f.service.selectModel(id, connectionId, rule.model);
  await send("manual");
  await f.service.saveSettings({
    ...settings,
    revision: 1,
    models: [{ ...connection, efforts: {} }],
  });
  await send("cleared");
  await f.service.selectModel(id, connectionId, plain);
  await send("plain");
  assert.deepEqual(requests, [
    [rule.model, "high"],
    [fallback, "low"],
    [rule.model, "high"],
    [rule.model, undefined],
    [plain, undefined],
  ]);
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
    const session = await f.service.create(randomUUID(), "思考表示");
    await f.service.send(session.id, randomUUID(), "確認");
    await until(
      async () => (await f.service.conversation(session.id)).status === "idle",
    );
    const view = await f.service.view(session.id);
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
    const session = await f.service.create(randomUUID(), "ストリーミング");
    await f.service.send(session.id, randomUUID(), "確認");
    await until(async () => {
      const view = await f.service.view(session.id);
      if (!view.progress.reasoning) return false;
      assert.equal(view.progress.generating, true);
      assert.equal(view.conversation.status, "running");
      assert.doesNotMatch(JSON.stringify(view), /private-live-signature/);
      return true;
    });
    await until(
      async () => (await f.service.conversation(session.id)).status === "idle",
    );
  } finally {
    await f.service.close();
  }
});
