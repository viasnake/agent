import type { View } from "../../src/api/contracts.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { questionInput } from "../../src/sessions/choices.js";
import { setupInput } from "../../src/sessions/setup.js";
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
