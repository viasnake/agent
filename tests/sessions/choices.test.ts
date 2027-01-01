import type { View } from "../../src/api/contracts.js";
import type { JsonObject } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { questionInput } from "../../src/sessions/choices.js";
import {
  setupDraft,
  setupInput,
  setupSummary,
} from "../../src/sessions/setup.js";
import { answer, call, fixture, until } from "../fixtures/support.js";

const question = {
  question: "比較するブランチは？",
  options: ["master", "release"],
};
const messages = (view: View) =>
  view.transcript.flatMap((entry) => entry.messages);

test("setup suggestions only stage bounded choices in the requesting turn", async (t) => {
  for (const bad of [
    { target: "openai", key: "secret" },
    { target: "mcp", command: "/bin/sh" },
    { target: "git", runSeconds: 2 },
    { target: "agent", runSeconds: 3601 },
    { target: "mcp", enabled: true, server: 1 },
    { target: "mcp", baseRevision: 2, server: 1 },
    { target: "mcp", baseRevision: 2, enabled: true, server: 0 },
    { target: "instructions", instruction: "a" },
    { target: "instructions", baseRevision: 1, instruction: "a\u202eb" },
    { target: "instructions", baseRevision: 1, instruction: "a".repeat(301) },
    { target: "agent", baseRevision: 1, instruction: "x" },
  ])
    assert.equal(setupInput.safeParse(bad).success, false);
  const draft = { target: "agent", runSeconds: 90 };
  const f = await fixture([call("propose_setup", draft), answer("review")]);
  t.after(async () => {
    await f.service.close();
    await rm(f.root, { recursive: true, force: true });
  });
  const before = f.service.settings.snapshot();
  const { id } = await f.service.sessions.create(randomUUID(), "setup");
  await f.service.admission.send(id, randomUUID(), "change timeout");
  await until(
    async () => (await f.service.sessions.conversation(id)).status === "idle",
  );
  assert.deepEqual((await f.service.history.view(id)).setup, {
    ...draft,
    revision: before.revision,
  });
  assert.deepEqual(f.service.settings.snapshot(), before);
  await f.service.saveSettings({
    revision: before.revision,
    instructions: before.instructions,
    models: [],
    mcp: [],
    limits: { ...before.limits, runSeconds: 90 },
  });
  assert.equal((await f.service.history.view(id)).setup, undefined);
  f.faux.setResponses([answer("next")]);
  await f.service.admission.send(id, randomUUID(), "next");
  await until(
    async () => (await f.service.sessions.conversation(id)).status === "idle",
  );
  assert.equal((await f.service.history.view(id)).setup, undefined);
});

test("Agent can inspect non-sensitive setup and propose an append without writing settings", async () => {
  await using f = await fixture();
  const { service } = f;
  const s = service.settings.snapshot();
  const secret = "test-only-private-key";
  await service.saveSettings({
    revision: s.revision,
    models: [
      {
        id: randomUUID(),
        name: "internal",
        provider: "openai",
        auth: "api_key",
        key: secret,
      },
    ],
    instructions: "Keep this private",
    limits: s.limits,
    mcp: [
      {
        id: randomUUID(),
        name: "private-server",
        enabled: false,
        transport: "stdio",
        command: "/private/binary",
      },
    ],
  });
  const before = service.settings.snapshot();
  const baseRevision = before.revision;
  const draft = {
    target: "instructions",
    baseRevision,
    instruction: "日本語で回答する",
  };
  f.faux.setResponses([
    call("inspect_setup", {}),
    call("propose_setup", draft),
    answer("review"),
  ]);
  const { id } = await service.sessions.create(randomUUID(), "setup");
  await service.admission.send(id, randomUUID(), "save my preference");
  await until(
    async () => (await service.sessions.conversation(id)).status === "idle",
  );
  const view = await service.history.view(id);
  const read = messages(view).find((m) => m.toolName === "inspect_setup");
  assert.ok(read && !read.isError);
  assert.deepEqual(JSON.parse(read.content), {
    revision: baseRevision,
    models: [{ provider: "openai", auth: "api_key", configured: true }],
    auto: false,
    mcp: [{ server: 1, transport: "stdio", enabled: false }],
    workCredentials: 0,
    hasInstructions: true,
    limits: s.limits,
  });
  assert.deepEqual(view.setup, { ...draft, revision: baseRevision });
  assert.deepEqual(service.settings.snapshot(), before);
  const propose = (v: unknown) =>
    setupDraft(v, before, (text) => service.redact(text));
  assert.throws(() => propose({ ...draft, instruction: secret }));
  assert.throws(() => propose({ ...draft, baseRevision: baseRevision - 1 }));
  const mcp = { target: "mcp", baseRevision, server: 1, enabled: true };
  assert.deepEqual(propose(mcp), { revision: baseRevision, proposal: mcp });
  assert.throws(() => propose({ ...mcp, server: 2 }));
  assert.throws(() => propose({ ...mcp, baseRevision: baseRevision - 1 }));
  assert.doesNotMatch(JSON.stringify(setupSummary(before)), /private|internal/);
});

test("a choice ends the response and is validated, deduplicated, and recorded as user input", async (t) => {
  const f = await fixture([call("request_user_input", question)]);
  t.after(async () => {
    await f.service.close();
    await rm(f.root, { recursive: true, force: true });
  });
  const { id } = await f.service.sessions.create(randomUUID(), "choose");
  await f.service.admission.send(id, randomUUID(), "compare");
  await until(async () => !!(await f.service.history.view(id)).question);
  const pending = (await f.service.history.view(id)).question!;
  assert.deepEqual(pending.options, question.options);
  assert.equal(f.faux.state.callCount, 1);
  const { id: other } = await f.service.sessions.create(randomUUID(), "other");
  const choose = (id: string, requestId: string, option: number) =>
    f.service.admission.send(id, requestId, "", false, [], {
      choice: { entryId: pending.entryId, option },
    });
  await assert.rejects(choose(other, randomUUID(), 0), { statusCode: 409 });
  await assert.rejects(choose(id, randomUUID(), 4), { statusCode: 409 });
  f.faux.setResponses([answer("verified choice")]);
  const key = randomUUID();
  assert.deepEqual(await choose(id, key, 1), { id });
  assert.deepEqual(await choose(id, key, 1), { id });
  await assert.rejects(choose(id, key, 0), { statusCode: 409 });
  await until(
    async () => (await f.service.sessions.conversation(id)).status === "idle",
  );
  await assert.rejects(choose(id, randomUUID(), 0), { statusCode: 409 });
  const view = await f.service.history.view(id);
  assert.equal(view.question, undefined);
  assert.equal(
    messages(view).filter(
      (message) =>
        message.role === "user" && message.content.startsWith("選択：release"),
    ).length,
    1,
  );
});

test("technical details are short, single-line and cannot disambiguate duplicate goals", () => {
  const parse = (info: unknown, second = "別の方法") =>
    questionInput.safeParse({
      ...question,
      options: [
        { label: "集計する", description: "列を保存します。", info },
        second,
      ],
    }).success;
  assert.ok(parse({ name: "x".repeat(60) }));
  assert.ok(!parse({ name: "CSV" }, "集計する"));
  for (const info of [
    null,
    {},
    { name: "CSV", command: "run" },
    { detail: ".csv" },
  ])
    assert.ok(!parse(info));
  for (const value of [
    " ",
    "x".repeat(61),
    "a\nb",
    "a\tb",
    "a\u202eb",
    "a\u2028b",
  ]) {
    assert.ok(!parse({ name: value }));
    assert.ok(!parse({ name: "CSV", detail: value }));
  }
});

test("goal, effect and optional format stay together from a tool call to a recorded decision", async () => {
  const prompt: JsonObject = {
    question: "テスト結果をどう使いますか？",
    options: [
      "保存しない",
      {
        label: "表を絞り込む",
        description: "各列にフィルターを付けます。",
        info: { name: " Excel ", detail: " .xlsx " },
      },
      {
        label: "共有する",
        description: "表を貼り付けます。",
        info: { name: "Markdown" },
      },
      { label: "要約を読む", description: "件数だけ表示します。" },
    ],
    recommendation: {
      index: 1,
      reason: "列ごとの絞り込みを希望されています。",
    },
  };
  await using f = await fixture([call("request_user_input", prompt)]);
  const { service } = f;
  const { id } = await service.sessions.create(randomUUID(), "formats");
  await service.admission.send(id, randomUUID(), "テスト結果を絞り込みたい");
  await until(
    async () => (await service.sessions.conversation(id)).status === "idle",
  );
  const view = await service.history.view(id);
  const result = messages(view).find(
    (m) => m.toolName === "request_user_input",
  );
  assert.ok(result && !result.isError);
  assert.match(
    result.content,
    /表を絞り込む（Excel .xlsx） — 各列にフィルターを付けます。/,
  );
  assert.match(result.content, /共有する（Markdown）/);
  const q = view.question!;
  assert.deepEqual(q.options, [
    "保存しない",
    "表を絞り込む",
    "共有する",
    "要約を読む",
  ]);
  assert.deepEqual(q.optionDetails, [
    null,
    "各列にフィルターを付けます。",
    "表を貼り付けます。",
    "件数だけ表示します。",
  ]);
  assert.deepEqual(q.optionInfo, [
    null,
    { name: "Excel", detail: ".xlsx" },
    { name: "Markdown" },
    null,
  ]);
  assert.deepEqual(q.recommendation, prompt.recommendation);
  f.faux.setResponses([answer("確認しました")]);
  await service.admission.send(id, randomUUID(), "", false, [], {
    choice: { entryId: q.entryId, option: 2 },
  });
  await until(
    async () => (await service.sessions.conversation(id)).status === "idle",
  );
  const saved = await service.history.view(id, "desktop");
  assert.equal(saved.question, undefined);
  assert.ok(
    messages(saved).some(
      (m) => m.role === "user" && m.content === "選択：共有する",
    ),
  );
  assert.deepEqual(
    messages(saved)
      .filter((m) => m.question)
      .map((m) => m.question),
    [q],
  );
});

test("decision context and option effects survive in project history after an answer", async (t) => {
  const prompt = {
    question: "移行の案内をいつ送りますか？",
    context: "切り替え日は金曜日です。",
    options: [
      {
        label: "今日送る",
        description: "利用者は事前に移行手順を確認できます。",
      },
      "金曜日に送る",
    ],
  };
  assert.equal(
    questionInput.safeParse({
      ...prompt,
      options: [prompt.options[0], "今日送る"],
    }).success,
    false,
  );
  const f = await fixture([
    call("project_report", {
      revision: 1,
      intent: "new",
      stage: "working",
      summary: "準備中",
    }),
    call("request_user_input", prompt),
  ]);
  t.after(async () => {
    await f.service.close();
    await rm(f.root, { recursive: true, force: true });
  });
  const { id } = await f.service.sessions.create(
    randomUUID(),
    "移行のお知らせ",
  );
  await f.service.admission.send(
    id,
    randomUUID(),
    "移行の案内を準備してください",
  );
  await until(
    async () =>
      (await f.service.projects.dashboard()).projects[0]?.status === "decision",
  );
  const pending = (await f.service.history.view(id)).question!;
  assert.deepEqual(pending.options, ["今日送る", "金曜日に送る"]);
  assert.equal(pending.context, prompt.context);
  assert.deepEqual(pending.optionDetails, [
    "利用者は事前に移行手順を確認できます。",
    null,
  ]);
  assert.deepEqual(
    (await f.service.projects.dashboard()).projects[0]?.question,
    pending,
  );
  f.faux.setResponses([call("request_user_input", question)]);
  await f.service.admission.send(id, randomUUID(), "", false, [], {
    choice: { entryId: pending.entryId, option: 0 },
  });
  await until(
    async () =>
      (await f.service.history.view(id)).question?.question ===
      question.question,
  );
  const { posts } = await f.service.projects.timeline(id);
  const asked = posts.find(
    (p) => p.questionId === pending.entryId && p.kind === "question",
  );
  assert.ok(asked?.detail);
  assert.ok(asked.detail.includes(prompt.context));
  assert.ok(asked.detail.includes("利用者は事前に移行手順を確認できます。"));
  assert.equal(
    posts.find((p) => p.questionId === pending.entryId && p.kind === "decision")
      ?.text,
    "選択：今日送る",
  );
});

test("a question in a mixed round cannot run a sibling file mutation", async (t) => {
  const f = await fixture([
    fauxAssistantMessage(
      [
        fauxToolCall("write", {
          path: "outputs/unwanted",
          content: "must not write",
        }),
        fauxToolCall("request_user_input", question),
      ],
      { stopReason: "toolUse" },
    ),
    call("request_user_input", question),
  ]);
  t.after(async () => {
    await f.service.close();
    await rm(f.root, { recursive: true, force: true });
  });
  const { id } = await f.service.sessions.create(
    randomUUID(),
    "isolated question",
  );
  await f.service.admission.send(id, randomUUID(), "choose first");
  await until(async () => !!(await f.service.history.view(id)).question);
  assert.match(
    messages(await f.service.history.view(id)).find(
      (message) => message.toolName === "write",
    )!.content,
    /on its own/,
  );
  assert.equal((await f.service.files.list(id)).files?.length, 0);
});
