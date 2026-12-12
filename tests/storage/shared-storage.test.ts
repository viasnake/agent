import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  access,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { git } from "../fixtures/git-review-fixture.js";
import {
  fixture,
  answer,
  call,
  until,
  TestRunner,
} from "../fixtures/support.js";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
async function sourceRepository(root: string) {
  const path = join(root, "source");
  await mkdir(path);
  await git(path, "init", "--initial-branch=trunk");
  await writeFile(join(path, "code.txt"), "original source\n");
  await git(path, "add", ".");
  await git(path, "commit", "-m", "initial");
  return path;
}
const idle = async (
  service: Awaited<ReturnType<typeof fixture>>["service"],
  id: string,
) =>
  until(
    async () => (await service.sessions.conversation(id)).status === "idle",
  );

test("shared files and clones survive forks, restart and session deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-shared-"));
  const source = await sourceRepository(root);
  const shared = join(root, "work/shared");
  const repo = join(shared, "repos/team/one");
  const note = join(shared, "reference.txt");
  const f = await fixture([], { root });
  f.faux.setResponses([
    (context) => {
      const request = JSON.stringify(context.messages);
      assert.ok(request.includes(shared));
      return fauxAssistantMessage(
        fauxToolCall("write", { path: note, content: "shared reference\n" }),
        { stopReason: "toolUse" },
      );
    },
    call("bash", {
      command: `mkdir -p ${quote(join(shared, "repos/team"))} && git clone -- ${quote(source)} ${quote(repo)}`,
    }),
    answer("A done"),
    call("read", { path: note }),
    call("edit", {
      path: note,
      oldText: "shared reference",
      newText: "reused reference",
    }),
    call("read", { path: join(repo, "code.txt") }),
    answer("B done"),
    call("read", { path: note }),
    answer("fork done"),
  ]);
  let service = f.service;
  try {
    const a = await service.sessions.create(randomUUID(), "A");
    const b = await service.sessions.create(randomUUID(), "B");
    assert.deepEqual((await service.files.list(a.id)).files, []);
    await assert.rejects(access(shared));
    await service.admission.send(
      a.id,
      randomUUID(),
      "store a reference and clone the repository",
    );
    await idle(service, a.id);
    assert.equal(await readFile(note, "utf8"), "shared reference\n");
    const head = await git(repo, "rev-parse", "HEAD");
    await writeFile(join(source, "code.txt"), "new upstream content\n");
    await git(source, "add", ".");
    await git(source, "commit", "-m", "advance upstream");
    await service.admission.send(
      b.id,
      randomUUID(),
      "read and update the existing shared files using their local state",
    );
    await idle(service, b.id);
    assert.equal(await readFile(note, "utf8"), "reused reference\n");
    assert.equal(await git(repo, "rev-parse", "HEAD"), head);
    assert.equal(
      await git(repo, "rev-parse", "refs/remotes/origin/trunk"),
      head,
    );
    assert.equal(
      await readFile(join(repo, "code.txt"), "utf8"),
      "original source\n",
    );
    assert.deepEqual((await service.files.list(b.id)).files, []);
    await assert.rejects(
      service.files.download(b.id, "../shared/reference.txt"),
    );
    const anchor = (await service.history.view(b.id)).transcript.find((entry) =>
      entry.messages.some((message) => message.content === "B done"),
    )!.id;
    const fork = await service.sessions.branch(
      b.id,
      randomUUID(),
      anchor,
      "fork",
    );
    await service.admission.send(
      fork.id,
      randomUUID(),
      "read the same shared reference",
    );
    await idle(service, fork.id);
    await assert.rejects(
      access(join(root, "work/conversations", fork.id, "repos")),
    );
    await service.deleteConversation(a.id);
    assert.equal(await readFile(note, "utf8"), "reused reference\n");
    assert.equal(await git(repo, "rev-parse", "HEAD"), head);
    await service.close();
    const reopened = await fixture(
      [call("read", { path: note }), answer("reopened")],
      { root },
    );
    service = reopened.service;
    await service.admission.send(b.id, randomUUID(), "reuse after restart");
    await idle(service, b.id);
    const read = (await service.history.view(b.id)).transcript
      .flatMap((entry) => entry.messages)
      .find((m) => m.toolName === "read");
    assert.equal(read?.content.trimEnd(), "reused reference");
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("optional worktrees are unregistered only for the deleted session and interrupted cleanup resumes from its saved plan", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-worktrees-"));
  const source = await sourceRepository(root);
  const runner = new TestRunner(join(root, "work"));
  const f = await fixture([], { root, runner });
  let service = f.service;
  try {
    const a = await service.sessions.create(
      randomUUID(),
      "delete this session",
    );
    const b = await service.sessions.create(randomUUID(), "keep this session");
    await runner.call(a.id, "init", {});
    await runner.call(b.id, "init", {});
    const repo = join(root, "work/shared/repo");
    await git(root, "clone", source, repo);
    const aPath = join(root, "work/conversations", a.id, "worktrees/one");
    const secondPath = join(root, "work/conversations", a.id, "worktrees/two");
    const bPath = join(root, "work/conversations", b.id, "worktrees/one");
    for (const [branch, path] of [
      ["a-one", aPath],
      ["a-two", secondPath],
      ["b-one", bPath],
    ]) {
      await mkdir(join(path!, ".."), { recursive: true });
      await git(repo, "worktree", "add", "-b", branch!, path!);
    }
    await writeFile(join(bPath, "code.txt"), "surviving dirty file\n");
    const head = await git(repo, "rev-parse", "HEAD");
    await assert.rejects(
      runner.call(a.id, "worktrees", {
        operation: "remove",
        targets: [{ path: repo, store: join(repo, ".git") }],
      }),
      /outside the deletion scope/,
    );
    await rm(secondPath, { recursive: true });
    const original = runner.call.bind(runner);
    runner.call = async (id, op, args, signal) => {
      if (op === "worktrees" && args.operation === "remove") {
        await original(
          id,
          op,
          { ...args, targets: (args.targets as unknown[]).slice(0, 1) },
          signal,
        );
        throw new Error("injected cleanup interruption");
      }
      return original(id, op, args, signal);
    };
    await assert.rejects(
      service.deleteConversation(a.id),
      /削除が完了していません/,
    );
    assert.equal(service.healthy(), false);
    const marker = JSON.parse(
      await readFile(join(root, "control/session-deletion.json"), "utf8"),
    );
    assert.equal(marker.worktrees.length, 2);
    await service.close();
    runner.call = original;
    service = (await fixture([], { root, runner })).service;
    const registered = await git(repo, "worktree", "list", "--porcelain");
    assert.ok(!registered.includes(aPath) && !registered.includes(secondPath));
    assert.ok(registered.includes(bPath));
    assert.equal(
      await readFile(join(bPath, "code.txt"), "utf8"),
      "surviving dirty file\n",
    );
    for (const branch of ["a-one", "a-two", "b-one"])
      assert.equal(await git(repo, "rev-parse", `refs/heads/${branch}`), head);
    assert.equal(await git(repo, "rev-parse", "HEAD"), head);
    await assert.rejects(access(join(root, "work/conversations", a.id)));
    await assert.rejects(access(join(root, "control/session-deletion.json")));
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a substituted shared directory fails closed and is never repaired", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep"), "untouched");
    await symlink(outside, join(f.root, "work/shared"));
    await assert.rejects(
      f.runner.call(randomUUID(), "init", {}),
      /Shared directory/,
    );
    assert.equal(await readFile(join(outside, "keep"), "utf8"), "untouched");
  } finally {
    await f.service.close();
    await rm(f.root, { recursive: true, force: true });
  }
});
