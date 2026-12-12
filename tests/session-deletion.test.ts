import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  readdir,
  readFile,
  mkdir,
  writeFile,
  symlink,
  rename,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fixture, answer, call, until, TestRunner } from "./support.js";
import { AgentDoc, defineDoc } from "@earendil-works/pi-durable";
import { requestDeletion } from "../src/session-deletion.js";
import { hash } from "../src/security.js";
import { ConversationsDoc, ReceiptDoc } from "../src/state.js";
import type { WorkerRequest } from "../src/execution/protocol.js";

test("service termination ignores deletion reopens and settles on normal close", async () => {
  const f = await fixture([answer("still usable")]);
  let closed = false;
  void f.service.closed.then(() => {
    closed = true;
  });
  try {
    const target = await f.service.create(randomUUID(), "delete");
    const survivor = await f.service.create(randomUUID(), "keep");
    await f.service.deleteConversation(target.id);
    assert.equal(f.service.healthy(), true);
    assert.equal(closed, false);
    await f.service.send(survivor.id, randomUUID(), "continue");
    await until(
      async () => (await f.service.conversation(survivor.id)).status === "idle",
    );
    assert.match(
      JSON.stringify(await f.service.view(survivor.id)),
      /still usable/,
    );
    assert.equal(closed, false);
  } finally {
    await f.service.close();
  }
  assert.equal(closed, true);
});

test("older managed conversations reopen as regular sessions and deletion purges their retired data", async () => {
  let f = await fixture([answer("saved reply")]);
  try {
    const former = await f.service.create(randomUUID(), "Saved conversation");
    const survivor = await f.service.create(randomUUID(), "Other conversation");
    const { piId } = await f.service.conversation(former.id);
    const attachment = await f.service.upload(
      former.id,
      randomUUID(),
      "saved.txt",
      Buffer.from("saved attachment"),
    );
    await f.service.send(former.id, randomUUID(), "saved input");
    await until(
      async () => (await f.service.conversation(former.id)).status === "idle",
    );
    const retiredFields = {
      coordinatorId: former.id,
      directiveVersion: 1,
      controlEpoch: 0,
      paused: false,
      budgetId: "related",
      dispatchSequence: 1,
    };
    const work = defineDoc({
      kind: "agent.coordinator",
      version: 1,
      scope: "session",
      initial: () => ({
        id: former.id,
        sequence: 1,
        inputVersion: 1,
        paused: false,
        epoch: 0,
        budgets: [
          {
            id: "related",
            sourceSessionId: former.id,
            sessionIds: [survivor.id],
            objective: "retired-deleted-objective",
          },
        ],
        commands: [
          {
            sequence: 1,
            sessionId: survivor.id,
            budgetId: "related",
            text: "retired-deleted-command",
            directiveVersion: 1,
            controlEpoch: 0,
          },
        ],
        events: [],
        sources: [former.id],
        checkpoint: { text: "retired-deleted-checkpoint", inputVersion: 1 },
      }),
      checkpointWhen: () => true,
    });
    const knowledge = defineDoc({
      kind: "agent.knowledge",
      version: 1,
      scope: "session",
      initial: () => ({
        notes: [] as { body: string; sources: { sessionId: string }[] }[],
      }),
      checkpointWhen: () => true,
    });
    await f.service.harness.commit(async (tx) => {
      const state = await tx.doc(ConversationsDoc);
      Object.assign(
        state.conversations.find((c) => c.id === former.id)!,
        {
          role: "coordinator",
          budgetId: "related",
        },
      );
      Object.assign(
        state.conversations.find((c) => c.id === survivor.id)!,
        retiredFields,
      );
      Object.assign(await tx.doc(AgentDoc, piId), {
        model: { provider: "agent-coordinator", modelId: "faux-1" },
        extensions: ["coordinator"],
        tools: { remove: ["write"] },
      });
      (await tx.doc(work)).sequence++;
      (await tx.doc(knowledge)).notes.push(
        {
          body: "retired-deleted-old-note",
          sources: [{ sessionId: former.id }],
        },
        {
          body: "unrelated private note",
          sources: [{ sessionId: survivor.id }],
        },
      );
    }, ctx);
    await f.service.harness.commit(async (tx) => {
      (await tx.doc(knowledge)).notes[0]!.body = "retired-deleted-current-note";
    }, ctx);
    await f.service.close();

    f = await fixture(
      [
        call("write", {
          path: "outputs/resumed.txt",
          content: "regular tools",
        }),
        answer("continued"),
      ],
      { root: f.root },
    );
    const view = await f.service.view(former.id);
    assert.equal(view.conversation.status, "idle");
    assert.match(JSON.stringify(view.transcript), /saved reply/);
    assert.equal(Object.hasOwn(view.conversation, "role"), false);
    const formerWork = await f.service.view(survivor.id);
    for (const field of Object.keys(retiredFields))
      assert.equal(Object.hasOwn(formerWork.conversation, field), false);
    assert.equal(
      (await f.service.download(former.id, attachment.path)).toString(),
      "saved attachment",
    );
    assert.equal(formerWork.transcript.length, 0);
    assert.equal(
      (await f.service.harness.snapshot(work, ctx))?.commands.length,
      1,
    );
    assert.equal(
      (await f.service.harness.snapshot(knowledge, ctx))?.notes.length,
      2,
    );
    await f.service.send(former.id, randomUUID(), "explicit new input");
    await until(
      async () => (await f.service.conversation(former.id)).status === "idle",
    );
    assert.equal(
      (await f.service.download(former.id, "outputs/resumed.txt")).toString(),
      "regular tools",
    );

    await f.service.deleteConversation(former.id);
    assert.deepEqual(
      (await f.service.harness.snapshot(knowledge, ctx))?.notes.map(
        (note) => note.body,
      ),
      ["unrelated private note"],
    );
    assert.equal(
      (await f.service.harness.snapshot(work, ctx))?.commands.length,
      0,
    );
    assert.equal((await f.service.view(survivor.id)).transcript.length, 0);
    await f.service.close();
    assert.doesNotMatch(
      (
        await readFile(join(f.root, "control/conversations-v1.sqlite"))
      ).toString(),
      /retired-deleted-/,
    );
  } finally {
    await f.service.close();
  }
});

test("purge removes old titles, text, images, memories and all workspace files while preserving unrelated data", async () => {
  let f = await fixture([answer("deleted-answer-unique-marker")]);
  const creation = randomUUID();
  const target = await f.service.create(
    creation,
    "deleted-title-unique-marker",
  );
  const keep = await f.service.create(randomUUID(), "survivor");
  await f.service.upload(
    keep.id,
    randomUUID(),
    "keep.txt",
    Buffer.from("keep"),
  );
  const base = join(f.root, "work/conversations", target.id);
  await f.service.upload(
    target.id,
    randomUUID(),
    "private.txt",
    Buffer.from("deleted-file-unique-marker"),
  );
  await writeFile(join(base, "root-file"), "private");
  await mkdir(join(base, "nested"));
  await symlink(
    join(f.root, "work/conversations", keep.id),
    join(base, "nested/link"),
  );
  await f.service.send(target.id, randomUUID(), "deleted-input-unique-marker");
  await until(
    async () => (await f.service.conversation(target.id)).status === "idle",
  );
  await f.service.renameConversation(
    target.id,
    "deleted-renamed-unique-marker",
  );
  const note = randomUUID();
  await f.service.memory.save({
    requestId: note,
    text: "deleted-memory-old-marker",
    source: { sessionId: target.id },
  });
  await f.service.memory.update(note, {
    revision: 1,
    text: "deleted-memory-new-marker",
  });
  await f.service.memory.save({
    requestId: randomUUID(),
    text: "surviving memory",
    source: { sessionId: keep.id },
  });
  const replay = {
    requestId: randomUUID(),
    text: "deleted-merged-memory-marker",
    source: { sessionId: keep.id },
  };
  await f.service.memory.save(replay);
  await f.service.memory.update(
    replay.requestId,
    { revision: 1, text: "deleted-merged-memory-new-marker" },
    { source: { sessionId: target.id } },
  );
  // Original admitted image bytes are also stored in Pi entries, independently of attachments/.
  const pi = await f.service.piConversation(target.id);
  await pi.submit(
    {
      type: "write",
      entry: {
        kind: "user",
        model: [
          {
            role: "user",
            timestamp: Date.now(),
            content: [
              {
                type: "image",
                mimeType: "image/png",
                data: "deleted-image-payload-marker",
              },
            ],
          },
        ],
      },
    },
    ctx,
  );
  const legacy = join(f.root, "control/state.sqlite");
  await writeFile(legacy, "legacy-preserved");
  try {
    await f.service.deleteConversation(target.id);
    await assert.rejects(f.service.memory.save(replay), { statusCode: 410 });
    await assert.rejects(stat(base), { code: "ENOENT" });
    assert.equal((await f.service.files(keep.id)).files!.length, 1);
    assert.deepEqual(
      (await f.service.memory.list()).map((item) => item.text),
      ["surviving memory"],
    );
    await f.service.close();
    const control = join(f.root, "control");
    for (const name of await readdir(control)) {
      const path = join(control, name);
      if (!(await stat(path)).isFile()) continue;
      assert.doesNotMatch(
        (await readFile(path)).toString(),
        /deleted-(?:title|renamed|input|answer|file|memory|image)-/,
      );
    }
    assert.equal(await readFile(legacy, "utf8"), "legacy-preserved");
    f = await fixture([answer("still usable")], { root: f.root });
    await assert.rejects(
      f.service.create(creation, "deleted-title-unique-marker"),
      { statusCode: 410 },
    );
    await f.service.deleteConversation(target.id);
    await f.service.send(keep.id, randomUUID(), "continue");
    await until(
      async () => (await f.service.conversation(keep.id)).status === "idle",
    );
    assert.match(JSON.stringify(await f.service.view(keep.id)), /still usable/);
  } finally {
    await f.service.close();
  }
});

test("purging a parent preserves only inherited fork history, allows new forks, and purges shared history after the last branch", async () => {
  let f = await fixture([
    call("write", { path: "outputs/shared.txt", content: "shared" }),
    answer("inherited-unique-marker"),
  ]);
  try {
    const parent = await f.service.create(randomUUID(), "parent");
    const inputRequest = randomUUID();
    await f.service.send(parent.id, inputRequest, "inherited-input-marker");
    await until(
      async () => (await f.service.conversation(parent.id)).status === "idle",
    );
    const entry = (await f.service.view(parent.id)).transcript.find((item) =>
      item.messages.some((message) =>
        message.content.includes("inherited-unique-marker"),
      ),
    )!;
    const first = await f.service.branch(
      parent.id,
      randomUUID(),
      entry.id,
      "fork",
    );
    const second = await f.service.branch(
      parent.id,
      randomUUID(),
      entry.id,
      "fork",
    );
    f.config.instructions = "not-inherited-config-marker";
    f.faux.setResponses([answer("not-inherited-private-marker")]);
    await f.service.send(parent.id, randomUUID(), "not-inherited-input-marker");
    await until(
      async () => (await f.service.conversation(parent.id)).status === "idle",
    );
    await f.service.deleteConversation(parent.id);
    for (const branch of [first, second])
      assert.match(
        JSON.stringify(await f.service.view(branch.id)),
        /inherited-unique-marker/,
      );
    const nested = await f.service.branch(
      first.id,
      randomUUID(),
      entry.id,
      "fork",
    );
    assert.doesNotMatch(
      JSON.stringify(
        await f.service.harness.snapshot(
          AgentDoc,
          (await f.service.conversation(nested.id)).piId,
          ctx,
        ),
      ),
      /not-inherited-config-marker/,
    );
    f.config.instructions = "";
    f.faux.setResponses([answer("branch response")]);
    const request = randomUUID();
    await f.service.send(nested.id, request, "branch input");
    await until(
      async () => (await f.service.conversation(nested.id)).status === "idle",
    );
    await f.service.close();
    assert.doesNotMatch(
      (
        await readFile(join(f.root, "control/conversations-v1.sqlite"))
      ).toString(),
      /not-inherited-(?:private|input|config)-marker/,
    );
    f = await fixture([], { root: f.root });
    await f.service.send(nested.id, request, "branch input");
    assert.match(
      JSON.stringify(await f.service.view(nested.id)),
      /branch response/,
    );
    for (const branch of [first, second, nested])
      await f.service.deleteConversation(branch.id);
    await f.service.close();
    assert.doesNotMatch(
      (
        await readFile(join(f.root, "control/conversations-v1.sqlite"))
      ).toString(),
      /inherited-(?:unique|input)-marker|branch input|branch response/,
    );
  } finally {
    await f.service.close();
  }
});

test("a failed deletion fails closed and restart completes the durable intent without inference", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-delete-"));
  class FailingRunner extends TestRunner {
    override async call(
      id: string,
      op: WorkerRequest["op"],
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ) {
      if (op === "delete_workspace") throw new Error("disk failure");
      return super.call(id, op, args, signal);
    }
  }
  let f = await fixture([], {
    root,
    runner: new FailingRunner(join(root, "work")),
  });
  const target = await f.service.create(randomUUID(), "delete on restart");
  let closed = false;
  void f.service.closed.then(() => {
    closed = true;
  });
  await f.service.upload(
    target.id,
    randomUUID(),
    "file.txt",
    Buffer.from("delete me"),
  );
  await assert.rejects(f.service.deleteConversation(target.id), {
    statusCode: 503,
  });
  assert.equal(f.service.healthy(), false);
  assert.equal(closed, true, "deletion failure must reach the entry point");
  await assert.rejects(f.service.create(randomUUID(), "blocked"), {
    statusCode: 503,
  });
  assert.ok(await readFile(join(root, "control/session-deletion.json")));
  await f.service.close();
  f = await fixture([], { root });
  try {
    assert.deepEqual(await f.service.list(), []);
    await assert.rejects(stat(join(root, "work/conversations", target.id)), {
      code: "ENOENT",
    });
    await assert.rejects(stat(join(root, "control/session-deletion.json")), {
      code: "ENOENT",
    });
    // Replay an intent left after the database replacement but before marker removal.
    await f.service.close();
    await requestDeletion(join(root, "control"), target.id);
    f = await fixture([], { root });
    assert.deepEqual(await f.service.list(), []);
  } finally {
    await f.service.close();
  }
});

test("workspace deletion unlinks session symlinks but refuses a replaced parent", async () => {
  const f = await fixture();
  try {
    const first = await f.service.create(randomUUID(), "first");
    const second = await f.service.create(randomUUID(), "second");
    const file = await f.service.upload(
      second.id,
      randomUUID(),
      "file",
      Buffer.from("keep"),
    );
    await symlink(
      join(f.root, "work/conversations", second.id),
      join(f.root, "work/conversations", first.id),
    );
    await f.service.deleteConversation(first.id);
    assert.equal(
      (await f.service.download(second.id, file.path)).toString(),
      "keep",
    );
    const parent = join(f.root, "work/conversations");
    await rename(parent, `${parent}-moved`);
    await symlink(`${parent}-moved`, parent);
    await assert.rejects(f.service.deleteConversation(second.id), {
      statusCode: 503,
    });
    assert.equal(
      await readFile(join(`${parent}-moved`, second.id, file.path), "utf8"),
      "keep",
    );
  } finally {
    await f.service.close();
  }
});

test("a full legacy receipt map still admits creates, inputs and branches and preserves replay through deletion", async (t) => {
  const f = await fixture();
  let service = f.service;
  t.after(() => service.close());
  const old = await service.create(randomUUID(), "old");
  const oldKey = randomUUID(),
    newKey = randomUUID(),
    messageKey = randomUUID(),
    forkKey = randomUUID();
  await service.harness.commit(async (tx) => {
    const state = await tx.doc(ConversationsDoc);
    const receipt = { hash: hash({ title: "old" }), id: old.id };
    const receipts = Object.fromEntries(
      Array.from({ length: 9999 }, () => [randomUUID(), receipt]),
    );
    state.receipts = { ...receipts, [oldKey]: receipt };
  }, ctx);
  await service.close();
  service = (await fixture([answer("accepted")], { root: f.root })).service;
  assert.deepEqual(await service.create(oldKey, "old"), old);
  const session = await service.create(newKey, "new");
  await service.send(session.id, messageKey, "hello");
  await until(
    async () => (await service.conversation(session.id)).status === "idle",
  );
  const entry = (await service.view(session.id)).transcript.find((e) =>
    e.messages.some((m) => m.role === "user"),
  )!;
  const fork = await service.branch(session.id, forkKey, entry.id, "fork");
  assert.deepEqual(
    await service.branch(session.id, forkKey, entry.id, "fork"),
    fork,
  );
  assert.equal(
    (await service.harness.snapshot(ReceiptDoc, messageKey, ctx))?.id,
    session.id,
  );
  assert.equal(
    Object.keys(
      (await service.harness.snapshot(ConversationsDoc, ctx))!.receipts!,
    ).length,
    10000,
  );
  await service.deleteConversation(session.id);
  await assert.rejects(service.create(newKey, "new"), { statusCode: 410 });
  assert.deepEqual(await service.create(oldKey, "old"), old);
  await assert.rejects(service.create(messageKey, "new"), { statusCode: 409 });
});
