import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { settingsInput } from "../../src/config/settings.js";
import { mcpToolName } from "../../src/mcp/tools.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  readFile,
  writeFile,
  symlink,
  link,
  mkdir,
  open,
  rename,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  fixture,
  answer,
  call,
  until,
  TestRunner,
} from "../fixtures/support.js";
import { assertFileDescriptorPath } from "../../src/execution/worker.js";
import { resumePrompt } from "../../src/sessions/transcript.js";
import { browseProjectSources } from "../../src/projects/sources.js";

test("Pi workspace tools preserve a leading @ and distinguish Unicode spaces", async () => {
  const path = "@notes/会議　メモ.md";
  await using f = await fixture([
    call("write", { path, content: "initial" }),
    call("read", { path }),
    call("edit", { path, edits: [{ oldText: "initial", newText: "updated" }] }),
    answer("done"),
  ]);
  const { sessions, admission, history, files } = f.service;
  const { id } = await sessions.create(randomUUID(), "literal paths");
  await files.workspace(id);
  const base = join(f.root, "work/conversations", id);
  for (const dir of ["@notes", "notes"]) {
    await mkdir(join(base, dir));
    await writeFile(join(base, dir, "会議 メモ.md"), "untouched");
  }
  await admission.send(id, randomUUID(), "Edit the named file");
  await until(async () => (await sessions.conversation(id)).status === "idle");
  const messages = (await history.view(id)).transcript.flatMap(
    (entry) => entry.messages,
  );
  assert.equal(
    messages.find((m) => m.toolName === "read")?.content.trimEnd(),
    "initial",
  );
  assert.equal(await readFile(join(base, path), "utf8"), "updated");
  for (const dir of ["@notes", "notes"]) {
    assert.equal(
      await readFile(join(base, dir, "会議 メモ.md"), "utf8"),
      "untouched",
    );
  }
});

test("a retried CSV request runs once and a follow-up edits a downloadable Markdown file", async () => {
  const { service, root, faux } = await fixture();
  try {
    const request = randomUUID(),
      { id } = await service.sessions.create(request, "CSV を整形する");
    assert.equal(
      (await service.sessions.create(request, "CSV を整形する")).id,
      id,
    );
    await assert.rejects(
      service.sessions.create(request, "別の依頼"),
      /requestId/,
    );
    const input = "name,total\n Alice , 12\nBob,3\n";
    const path = await service.files.upload(
      id,
      randomUUID(),
      "raw.csv",
      Buffer.from(input),
    );
    const base = join(root, "work/conversations", id);
    faux.setResponses([
      call("read", { path: path.path }),
      call("write", {
        path: "outputs/clean.csv",
        content: "name,total\nAlice,12\nBob,3\n",
      }),
      call("bash", { command: "wc -l < outputs/clean.csv >> runs" }),
      answer("整形した CSV を outputs/clean.csv に保存しました。"),
    ]);
    const sendId = randomUUID();
    await service.admission.send(id, sendId, "CSV を整形して CSV を返して");
    await until(
      async () => (await service.sessions.conversation(id)).status === "idle",
    );
    assert.equal(
      (await service.files.list(id)).files![0]!.path,
      "outputs/clean.csv",
    );
    assert.equal(
      (await service.files.download(id, "outputs/clean.csv")).toString(),
      "name,total\nAlice,12\nBob,3\n",
    );
    const read = (await service.history.view(id)).transcript
      .flatMap((entry) => entry.messages)
      .find((m) => m.toolName === "read");
    assert.equal(read?.content.trimEnd(), input.trimEnd());
    const calls = faux.state.callCount;
    await service.admission.send(id, sendId, "CSV を整形して CSV を返して");
    const retried = await service.sessions.conversation(id);
    assert.equal(retried.status, "idle");
    assert.equal(retried.requests, calls);
    assert.equal(faux.state.callCount, calls);
    await assert.rejects(
      service.admission.send(id, sendId, "changed"),
      /requestId/,
    );
    faux.setResponses([
      call("write", {
        path: "outputs/note.md",
        content: "# 手順\n\nCSV を読みます。\n",
      }),
      call("edit", {
        path: "outputs/note.md",
        edits: [{ oldText: "読みます", newText: "確認します" }],
      }),
      answer("Markdown を作成しました。PDF はありません。"),
    ]);
    await service.admission.send(
      id,
      randomUUID(),
      "続けて Markdown の手順を作って",
    );
    await until(
      async () => (await service.sessions.conversation(id)).status === "idle",
    );
    assert.equal((await service.sessions.list()).length, 1);
    assert.match(
      (await service.files.download(id, "outputs/note.md")).toString(),
      /確認します/,
    );
    assert.equal(await readFile(join(base, "runs"), "utf8"), "3\n");
  } finally {
    await service.close();
  }
});

test("independent sessions execute bash concurrently; stopping one retains its input and lets the other finish", async () => {
  const { service, root, faux } = await fixture([
    call("bash", {
      command: "echo $$ > child.pid; printf ready > started; sleep 30",
    }),
    call("bash", {
      command:
        "echo $$ > second.pid; while [ ! -f release ]; do sleep 0.1; done; echo survived > finished",
    }),
    answer("second finished"),
  ]);
  try {
    const { id } = await service.sessions.create(randomUUID(), "中断"),
      other = await service.sessions.create(randomUUID(), "別の会話");
    await service.admission.send(id, randomUUID(), "待って");
    const base = join(root, "work/conversations", id);
    await until(async () =>
      readFile(join(base, "started")).then(
        () => true,
        () => false,
      ),
    );
    await service.files.upload(
      other.id,
      randomUUID(),
      "input.txt",
      Buffer.from("input"),
    );
    await service.admission.send(other.id, randomUUID(), "run concurrently");
    const second = join(root, "work/conversations", other.id);
    await until(async () =>
      readFile(join(second, "second.pid")).then(
        () => true,
        () => false,
      ),
    );
    const notes = ["CSV の列名は変えないで", "日付は昇順で"];
    for (const note of notes)
      await service.admission.send(id, randomUUID(), note);
    assert.deepEqual((await service.history.view(id)).pendingInputs, notes);
    const pid = Number(await readFile(join(base, "child.pid"), "utf8"));
    await service.lifecycle.stop(id);
    assert.equal(
      (await service.sessions.conversation(id)).status,
      "interrupted",
    );
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    const stopped = await service.history.view(id);
    assert.deepEqual(stopped.pendingInputs, notes);
    assert.doesNotMatch(
      JSON.stringify(stopped.transcript),
      /CSV の列名は変えないで/,
    );
    assert.equal(
      (await service.sessions.conversation(other.id)).status,
      "running",
    );
    await writeFile(join(second, "release"), "");
    await until(
      async () =>
        (await service.sessions.conversation(other.id)).status === "idle",
    );
    assert.equal(
      (await readFile(join(second, "finished"), "utf8")).trim(),
      "survived",
    );
    faux.setResponses([
      call("bash", { command: "test -f started && printf resumed" }),
      answer("再開しました"),
    ]);
    await service.admission.send(id, randomUUID(), "", true);
    await until(
      async () => (await service.sessions.conversation(id)).status === "idle",
    );
    const resumed = await service.history.view(id);
    assert.deepEqual(resumed.pendingInputs, []);
    assert.deepEqual(
      resumed.transcript
        .reverse()
        .flatMap((e) =>
          e.messages.filter((m) => m.role === "user").map((m) => m.content),
        ),
      ["待って", ...notes],
    );
    assert.match(JSON.stringify(resumed), /resumed/);
    assert.doesNotMatch(JSON.stringify(resumed), /外部更新は完了した可能性/);
    assert.equal(
      (await service.sessions.conversation(other.id)).status,
      "idle",
    );
  } finally {
    await service.close();
  }
});

test("resume notes retain their author across conversation views, exports and evidence", async (t) => {
  const f = await fixture([answer("続けました")]);
  t.after(() => f.service.close());
  const { id } = await f.service.sessions.create(randomUUID(), "再開時の補足");
  const note = "先に表を仕上げてください。";
  await f.service.admission.send(id, randomUUID(), note, true);
  await until(
    async () => (await f.service.sessions.conversation(id)).status === "idle",
  );
  const conversation = await f.service.sessions.conversation(id);
  const pi = (await f.service.harness.conversation(conversation.piId, ctx))!;
  const resume = (await pi.entries({}, 40, undefined, ctx)).items.find(
    (e) => e.kind === "agent.resume",
  )!;
  assert.match(
    JSON.stringify(resume.model),
    /状態を確認して、前の依頼を続けてください/,
  );
  assert.deepEqual(
    (await f.service.history.view(id)).transcript.flatMap((entry) =>
      entry.messages.filter((m) => m.role === "user").map((m) => m.content),
    ),
    [note],
  );
  assert.equal(
    (await f.service.history.search(id, "外部更新")).matches.length,
    0,
  );
  assert.equal(
    (await f.service.history.search(id, "先に表")).matches[0]?.text,
    note,
  );
  assert.equal(
    (await f.service.memory.search({ query: "外部更新" }, true)).matches.length,
    0,
  );
  const exported = (await f.service.history.export(id)).toString();
  assert.ok(exported.includes(note));
  assert.ok(!exported.includes(resumePrompt));
  const sources = await browseProjectSources(
    pi,
    { entryId: resume.id },
    (x) => x,
  );
  assert.deepEqual(sources.records, [
    { entryId: resume.id, tool: "user input", output: note },
  ]);
  f.faux.setResponses([answer("引用を受け取りました")]);
  await f.service.admission.send(id, randomUUID(), resumePrompt);
  await until(
    async () => (await f.service.sessions.conversation(id)).status === "idle",
  );
  assert.equal(
    (await f.service.history.search(id, "外部更新")).matches.length,
    1,
  );
});

test("failed bash reports its exit status and a deadline terminates the running process", async () => {
  const f = await fixture([
    call("bash", { command: "printf expected-error; exit 7" }),
    answer("コマンドは失敗しました。"),
  ]);
  try {
    const { id } = await f.service.sessions.create(randomUUID(), "失敗");
    await f.service.admission.send(id, randomUUID(), "実行");
    await until(
      async () => (await f.service.sessions.conversation(id)).status === "idle",
    );
    const failure = (await f.service.history.view(id)).transcript
      .flatMap((entry) => entry.messages)
      .find((m) => m.toolName === "bash");
    assert.ok(failure?.isError);
    assert.match(failure.content, /expected-error/);
    assert.match(failure.content, /\bcode 7\b/);

    f.config.limits.runSeconds = 1;
    f.faux.setResponses([
      call("bash", { command: "echo $$ > timed.pid; exec sleep 30" }),
    ]);
    await f.service.admission.send(id, randomUUID(), "期限");
    await until(
      async () =>
        (await f.service.sessions.conversation(id)).status === "interrupted",
    );
    const pid = Number(
      await readFile(
        join(f.root, "work/conversations", id, "timed.pid"),
        "utf8",
      ),
    );
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    await f.service.close();
  }
});

test("restart preserves Pi history and work files until explicit continuation", async () => {
  let f = await fixture([
    call("write", { path: "outputs/keep.txt", content: "retained" }),
    answer("保存しました"),
  ]);
  const { id } = await f.service.sessions.create(randomUUID(), "永続化");
  await f.service.admission.send(id, randomUUID(), "保存");
  await until(
    async () => (await f.service.sessions.conversation(id)).status === "idle",
  );
  await f.service.close();
  f = await fixture([answer("再開しました")], { root: f.root });
  const replies = async () =>
    (await f.service.history.view(id)).transcript
      .flatMap((entry) => entry.messages)
      .filter((m) => m.role === "assistant" && !m.toolCalls.length)
      .map((m) => m.content);
  try {
    assert.equal(
      (await f.service.files.download(id, "outputs/keep.txt")).toString(),
      "retained",
    );
    assert.deepEqual(await replies(), ["保存しました"]);
    assert.equal((await f.service.sessions.conversation(id)).requests, 2);
    await f.service.admission.send(id, randomUUID(), "続きをお願いします");
    await until(
      async () => (await f.service.sessions.conversation(id)).status === "idle",
    );
    assert.deepEqual(await replies(), ["再開しました", "保存しました"]);
  } finally {
    await f.service.close();
  }
});

test("configured stdio MCP tool is listed and called using the real official client and server", async () => {
  const f = await fixture();
  try {
    const settings = f.service.settings.public();
    const serverId = randomUUID();
    await f.service.saveSettings(
      settingsInput.parse({
        ...settings,
        mcp: [
          {
            id: serverId,
            name: "fixture",
            enabled: true,
            transport: "stdio",
            command: process.execPath,
            args: [resolve(".test-dist/tests/fixtures/mcp-server.js")],
          },
        ],
      }),
    );
    f.faux.setResponses([
      call(mcpToolName(serverId, "greet"), {
        name: "Pi",
      }),
      answer("挨拶しました"),
    ]);
    const { id } = await f.service.sessions.create(randomUUID(), "MCP");
    await f.service.admission.send(id, randomUUID(), "挨拶");
    await until(
      async () => (await f.service.sessions.conversation(id)).status === "idle",
    );
    assert.match(JSON.stringify(await f.service.history.view(id)), /Hello Pi/);
    await f.service.saveSettings({
      ...settings,
      revision: f.service.settings.revision,
    });
    const [tool] = (await f.service.history.usageStatistics({ id }, ctx)).tools;
    assert.equal(tool?.calls, 1);
    assert.equal(tool?.label, "fixture/greet");
  } finally {
    await f.service.close();
  }
});

test("downloads reject traversal, absolute paths, symlinks, hardlinks, FIFO and oversized files", async () => {
  const { service, root } = await fixture();
  try {
    const { id } = await service.sessions.create(randomUUID(), "境界");
    const attachment = await service.files.upload(
      id,
      randomUUID(),
      "init.txt",
      Buffer.from("init"),
    );
    const base = join(root, "work/conversations", id);
    await writeFile(join(base, "outputs/good.csv"), "a,b\n1,2\n");
    await symlink("/etc/passwd", join(base, "outputs/link"));
    await mkdir(join(base, "outside"));
    await writeFile(join(base, "outside/private"), "secret");
    await symlink("../outside", join(base, "outputs/parent"));
    await link(join(base, "outside/private"), join(base, "outputs/hard"));
    assert.equal(spawnSync("mkfifo", [join(base, "outputs/pipe")]).status, 0);
    const large = await open(join(base, "outputs/large"), "w");
    await large.truncate(20971521);
    await large.close();
    for (const path of [
      "../outside/private",
      "/etc/passwd",
      "attachments/raw.csv",
      "outputs/link",
      "outputs/parent/private",
      "outputs/hard",
      "outputs/pipe",
      "outputs/large",
    ])
      await assert.rejects(service.files.download(id, path), path);
    assert.equal(
      (await service.files.download(id, "outputs/good.csv")).toString(),
      "a,b\n1,2\n",
    );
    assert.deepEqual(
      (await service.files.list(id)).files?.map((file) => file.path),
      ["outputs/good.csv", attachment.path],
    );
    assert.equal(
      (await service.files.download(id, attachment.path)).toString(),
      "init",
    );
    for (const name of ["link", "parent", "hard", "pipe", "large"]) {
      await rename(
        join(base, "outputs", name),
        join(base, "attachments", name),
      );
      await assert.rejects(
        service.files.download(
          id,
          `attachments/${name === "parent" ? "parent/private" : name}`,
        ),
      );
    }
    assert.deepEqual(
      (await service.files.list(id)).files?.map((file) => file.path),
      ["outputs/good.csv", attachment.path],
    );
    await assert.rejects(
      service.files.upload(id, randomUUID(), "big", Buffer.alloc(20971521)),
      /上限/,
    );
  } finally {
    await service.close();
  }
});

test("unconfigured models and unavailable workers refuse execution without losing history", async () => {
  const f = await fixture([], { noModel: true });
  try {
    const { id } = await f.service.sessions.create(randomUUID(), "モデルなし");
    assert.equal((await f.service.history.view(id)).modelConfigured, false);
    await assert.rejects(
      f.service.admission.send(id, randomUUID(), "hello"),
      /モデル/,
    );
    assert.equal((await f.service.sessions.list()).length, 1);
  } finally {
    await f.service.close();
  }
  const configured = await fixture([answer("must not run")]);
  try {
    (configured.runner as TestRunner).available = false;
    const { id } = await configured.service.sessions.create(
      randomUUID(),
      "Unavailable worker",
    );
    await assert.rejects(
      configured.service.admission.send(id, randomUUID(), "hello"),
      /作業 UID・通信制限・子プロセスの回収を確認できません/,
    );
    assert.equal(
      (await configured.service.sessions.conversation(id)).status,
      "idle",
    );
    assert.equal(
      (await configured.service.history.view(id)).transcript.length,
      0,
    );
  } finally {
    await configured.service.close();
  }
});

test("an opened file whose parent moved outside the expected path is refused", async () => {
  const f = await fixture();
  try {
    const { id } = await f.service.sessions.create(randomUUID(), "FD race");
    await f.service.files.upload(
      id,
      randomUUID(),
      "init.txt",
      Buffer.from("init"),
    );
    const base = join(f.root, "work/conversations", id),
      path = join(base, "outputs/file");
    await writeFile(path, "safe");
    const handle = await open(path, "r");
    try {
      await rename(join(base, "outputs"), join(base, "moved"));
      await assert.rejects(assertFileDescriptorPath(handle.fd, path));
    } finally {
      await handle.close();
    }
  } finally {
    await f.service.close();
  }
});

test("an unavailable provider model is refused before input admission or work initialization", async () => {
  const f = await fixture();
  try {
    const { id } = await f.service.sessions.create(
      randomUUID(),
      "Unavailable model",
      undefined,
      "chat-latest",
    );
    await assert.rejects(
      f.service.admission.send(id, randomUUID(), "hello"),
      /モデルを選び直してください/,
    );
    assert.equal((await f.service.sessions.conversation(id)).status, "idle");
    assert.equal(
      (await f.service.sessions.conversation(id)).workspaceCreated,
      false,
    );
    assert.equal((await f.service.history.view(id)).transcript.length, 0);
  } finally {
    await f.service.close();
  }
});

test("session deletion purges history and files and survives restart without create replay", async () => {
  let f = await fixture([
    call("write", { path: "outputs/keep.txt", content: "retained" }),
    answer("保存しました"),
  ]);
  const creation = randomUUID();
  const { id } = await f.service.sessions.create(
    creation,
    "削除するセッション",
  );
  const other = await f.service.sessions.create(randomUUID(), "残すセッション");
  await f.service.admission.send(id, randomUUID(), "保存して");
  await until(
    async () => (await f.service.sessions.conversation(id)).status === "idle",
  );
  const piId = (await f.service.sessions.conversation(id)).piId;
  await f.service.deleteConversation(id);
  await f.service.deleteConversation(id);
  await f.service.close();
  f = await fixture([], { root: f.root });
  try {
    assert.deepEqual(
      (await f.service.sessions.list()).map((c) => c.id),
      [other.id],
    );
    for (const request of [
      () => f.service.history.view(id),
      () => f.service.files.list(id),
      () => f.service.files.download(id, "outputs/keep.txt"),
      () => f.service.files.image(id, 1, 0, 0),
      () => f.service.sessions.piConversation(id),
      () => f.service.files.upload(id, randomUUID(), "file", Buffer.from("x")),
      () => f.service.admission.send(id, randomUUID(), "復活しない"),
      () => f.service.admission.send(id, randomUUID(), "", true),
      () => f.service.sessions.selectModel(id, randomUUID()),
      () => f.service.lifecycle.stop(id),
    ])
      await assert.rejects(request(), { statusCode: 404 });
    await assert.rejects(
      f.service.sessions.create(creation, "削除するセッション"),
      {
        statusCode: 410,
      },
    );
    await assert.rejects(f.service.deleteConversation(randomUUID()), {
      statusCode: 404,
    });
    await assert.rejects(
      readFile(join(f.root, "work/conversations", id, "outputs/keep.txt")),
      { code: "ENOENT" },
    );
    const { BACKGROUND_CONTEXT: context } =
      await import("@earendil-works/chord/context");
    const pi = await f.service.harness.conversation(piId, context);
    assert.equal(pi, undefined);
  } finally {
    await f.service.close();
  }
});

test("session deletion rejects active execution and serializes against input admission", async () => {
  const f = await fixture([call("bash", { command: "sleep 30" })]);
  try {
    const { id } = await f.service.sessions.create(randomUUID(), "実行中");
    const other = await f.service.sessions.create(randomUUID(), "待機中");
    await f.service.admission.send(id, randomUUID(), "実行");
    await assert.rejects(f.service.deleteConversation(id), { statusCode: 409 });
    await assert.rejects(f.service.deleteConversation(other.id), {
      statusCode: 409,
    });
    assert.equal((await f.service.sessions.conversation(id)).status, "running");
    await f.service.lifecycle.stop(id);
    await f.service.deleteConversation(other.id);
    await f.service.deleteConversation(id);
    assert.deepEqual(await f.service.sessions.list(), []);

    const next = await f.service.sessions.create(randomUUID(), "同時操作");
    const deleted = f.service.deleteConversation(next.id);
    const sent = f.service.admission.send(next.id, randomUUID(), "遅れた入力");
    const results = await Promise.allSettled([deleted, sent]);
    assert.equal(results[0]!.status, "fulfilled");
    assert.equal(results[1]!.status, "rejected");
    await assert.rejects(f.service.sessions.conversation(next.id), {
      statusCode: 404,
    });
  } finally {
    await f.service.close();
  }
});

test("renaming and bounded search preserve selection; branching is atomic and never replays tools before explicit input", async () => {
  const f = await fixture([
    call("bash", {
      command: "printf once >> effect; printf output > outputs/result.txt",
    }),
    answer("original response needle"),
  ]);
  try {
    const { id } = await f.service.sessions.create(randomUUID(), "original");
    const originalText = `original input needle\n${"x".repeat(20000)}`;
    await f.service.admission.send(id, randomUUID(), originalText);
    await until(
      async () => (await f.service.sessions.conversation(id)).status === "idle",
    );
    const before = await f.service.sessions.conversation(id);
    const renamed = await f.service.sessions.rename(id, "renamed");
    assert.equal(renamed.title, "renamed");
    assert.equal(renamed.model, before.model);
    assert.equal(renamed.updatedAt, before.updatedAt);
    const entries = (await f.service.history.view(id)).transcript;
    const input = entries.find((entry) =>
      entry.messages.some((message) => message.role === "user"),
    )!;
    assert.equal(
      input.messages.find((message) => message.role === "user")!.content,
      originalText,
      "Editing must receive the full admitted user text",
    );
    const response = entries.find((entry) =>
      entry.messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content.includes("original response"),
      ),
    )!;
    const matches = await f.service.history.search(id, "NEEDLE");
    assert.equal(matches.matches.length, 2);
    assert.match(
      (await f.service.history.export(id)).toString(),
      /original input needle/,
    );
    const limit = f.config.limits.fileBytes;
    f.config.limits.fileBytes = 16;
    await assert.rejects(f.service.history.export(id), { statusCode: 413 });
    f.config.limits.fileBytes = limit;
    const key = randomUUID();
    const branch = await f.service.sessions.branch(
      id,
      key,
      response.id,
      "fork",
    );
    assert.deepEqual(
      await f.service.sessions.branch(id, key, response.id, "fork"),
      branch,
    );
    await assert.rejects(
      f.service.sessions.branch(id, key, response.id, "regenerate"),
      {
        statusCode: 409,
      },
    );
    assert.equal(
      (await f.service.sessions.conversation(branch.id)).workspaceCreated,
      false,
    );
    assert.equal(
      (await f.service.sessions.conversation(branch.id)).parentId,
      id,
    );
    assert.equal(
      (await f.service.sessions.conversation(branch.id)).model,
      before.model,
    );
    assert.equal(
      (await f.service.sessions.conversation(branch.id)).requests,
      0,
    );
    assert.match(
      JSON.stringify(await f.service.history.view(branch.id)),
      /original response needle/,
    );
    assert.deepEqual((await f.service.files.list(branch.id)).files, []);
    assert.equal(
      await readFile(join(f.root, "work/conversations", id, "effect"), "utf8"),
      "once",
    );
    await assert.rejects(
      f.service.sessions.branch(id, randomUUID(), 999999, "fork"),
      {
        statusCode: 400,
      },
    );
    await assert.rejects(
      f.service.sessions.branch(branch.id, randomUUID(), response.id, "edit"),
      { statusCode: 400 },
    );

    const regenerated = await f.service.sessions.branch(
      id,
      randomUUID(),
      response.id,
      "regenerate",
    );
    assert.doesNotMatch(
      JSON.stringify(await f.service.history.view(regenerated.id)),
      /original response needle/,
    );
    assert.match(
      JSON.stringify(await f.service.history.view(regenerated.id)),
      /original input needle/,
    );
    f.faux.setResponses([answer("new response")]);
    const run = randomUUID();
    await f.service.admission.send(regenerated.id, run, "", false, [], {
      continuing: true,
    });
    await until(
      async () =>
        (await f.service.sessions.conversation(regenerated.id)).status ===
        "idle",
    );
    await f.service.admission.send(regenerated.id, run, "", false, [], {
      continuing: true,
    });
    assert.equal(
      (await f.service.sessions.conversation(regenerated.id)).requests,
      1,
    );
    assert.match(
      JSON.stringify(await f.service.history.view(regenerated.id)),
      /new response/,
    );
    assert.equal(
      await readFile(join(f.root, "work/conversations", id, "effect"), "utf8"),
      "once",
    );

    const edited = await f.service.sessions.branch(
      id,
      randomUUID(),
      input.id,
      "edit",
    );
    assert.doesNotMatch(
      JSON.stringify(await f.service.history.view(edited.id)),
      /original input needle/,
    );
    f.faux.setResponses([answer("edited response")]);
    await f.service.admission.send(
      edited.id,
      randomUUID(),
      "edited input",
      false,
      [],
      {
        source: { sessionId: id, entryId: input.id },
      },
    );
    await until(
      async () =>
        (await f.service.sessions.conversation(edited.id)).status === "idle",
    );
    assert.match(
      JSON.stringify(await f.service.history.view(edited.id)),
      /edited input/,
    );
    assert.match(
      JSON.stringify(await f.service.history.view(id)),
      /original input needle/,
    );
    await f.service.deleteConversation(id);
    await assert.rejects(f.service.history.search(id, "needle"), {
      statusCode: 404,
    });
    await assert.rejects(f.service.sessions.rename(id, "restore"), {
      statusCode: 404,
    });
    assert.match(
      JSON.stringify(await f.service.history.view(branch.id)),
      /original response needle/,
    );
  } finally {
    await f.service.close();
  }
});

test("concurrent work sessions retain their model credentials and cancellation", async () => {
  const faux = fauxProvider({
    tokensPerSecond: Infinity,
    models: [{ id: "gpt-4.1" }, { id: "gpt-4.1-mini" }],
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let childStarted = false;
  faux.setResponses([
    async () => {
      childStarted = true;
      await gate;
      return fauxAssistantMessage("child");
    },
    async () => {
      await gate;
      return fauxAssistantMessage("sibling");
    },
  ]);
  const seen: { key?: string; model: string; signal?: AbortSignal }[] = [];
  const provider = {
    ...faux.provider,
    id: "openai",
    auth: openaiProvider().auth,
    getModels: () =>
      faux.provider.getModels().map((m) => ({ ...m, provider: "openai" })),
    streamSimple: ((model, context, options) => {
      seen.push({
        key: options?.apiKey,
        model: model.id,
        signal: options?.signal,
      });
      return faux.provider.streamSimple(model, context, options);
    }) as typeof faux.provider.streamSimple,
  };
  const { service } = await fixture([], { provider });
  try {
    const {
      schemaVersion: _,
      hostId: __,
      ...snapshot
    } = service.settings.snapshot();
    const first = randomUUID(),
      second = randomUUID();
    await service.saveSettings(
      settingsInput.parse({
        ...snapshot,
        models: [
          {
            id: first,
            provider: "openai",
            key: "fixture-first-secret",
          },
          {
            id: second,
            provider: "openai",
            key: "fixture-second-secret",
          },
        ],
      }),
    );
    const child = await service.sessions.create(
      randomUUID(),
      "independent",
      second,
      "gpt-4.1-mini",
    );
    await service.admission.send(child.id, randomUUID(), "long work");
    await until(async () => childStarted);
    const sibling = await service.sessions.create(
      randomUUID(),
      "second independent",
      first,
      "gpt-4.1",
    );
    await service.admission.send(sibling.id, randomUUID(), "parallel work");
    await until(async () => seen.length === 2);
    assert.deepEqual(
      seen.map(({ key, model }) => ({ key, model })),
      [
        { key: "fixture-second-secret", model: "gpt-4.1-mini" },
        { key: "fixture-first-secret", model: "gpt-4.1" },
      ],
    );
    assert.notEqual(seen[0]!.signal, seen[1]!.signal);
    assert.equal(seen[0]!.signal?.aborted, false);
    release();
    await until(async () => !service.busy);
  } finally {
    release();
    await service.close();
  }
});
