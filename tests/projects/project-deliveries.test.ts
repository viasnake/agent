import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { appendPost, timelinePageSize } from "../../src/projects/timeline.js";
import { ProjectDoc } from "../../src/projects/state.js";
import { fixture } from "../fixtures/support.js";

test("written delivery history uses stable exclusive cursors across sparse timeline pages", async (t) => {
  const { service, root } = await fixture();
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const { id } = await service.sessions.create(
    randomUUID(),
    "履歴",
    undefined,
    undefined,
    true,
  );
  const normal = await service.sessions.create(randomUUID(), "通常");
  const owner = await service.sessions.conversation(id);
  assert.deepEqual(await service.projects.deliveries(id), {
    deliveries: [],
    before: null,
  });
  await assert.rejects(service.projects.deliveries(normal.id), {
    statusCode: 404,
  });
  await service.harness.commit(async (tx) => {
    const project = await tx.doc(ProjectDoc, owner.piId);
    for (let i = 1; i <= 11; i++) {
      project.revision = i;
      await appendPost(tx, owner.piId, project, {
        actor: "lead",
        kind: "delivery",
        text: "納品 " + i,
        deliverable: "本文 " + i,
        review: { evidence: "確認 " + i, reason: "OK", sources: [] },
      });
    }
    await appendPost(tx, owner.piId, project, {
      actor: "lead",
      kind: "delivery",
      text: "ファイルのみ",
      files: [{ path: "example.txt" }],
    });
    for (let i = 0; i < timelinePageSize * 4; i++)
      await appendPost(tx, owner.piId, project, {
        actor: "member",
        kind: "progress",
        text: String(i),
      });
  }, ctx);
  const sparse = await service.projects.deliveries(id);
  assert.deepEqual(sparse.deliveries, []);
  assert.ok(sparse.before);
  const other = await service.sessions.create(
    randomUUID(),
    "別の履歴",
    undefined,
    undefined,
    true,
  );
  assert.deepEqual(await service.projects.deliveries(other.id), {
    deliveries: [],
    before: null,
  });
  await service.harness.commit(async (tx) => {
    const project = await tx.doc(ProjectDoc, owner.piId);
    await appendPost(tx, owner.piId, project, {
      actor: "lead",
      kind: "delivery",
      text: "新着",
      deliverable: "最新の本文",
    });
  }, ctx);
  const recent = await service.projects.deliveries(id, sparse.before);
  assert.deepEqual(
    recent.deliveries.map((d) => d.revision),
    [11, 10, 9, 8, 7, 6, 5, 4],
  );
  assert.deepEqual(Object.keys(recent.deliveries[0]!).sort(), [
    "at",
    "id",
    "revision",
    "text",
  ]);
  assert.ok(recent.before);
  const older = await service.projects.deliveries(id, recent.before);
  assert.deepEqual(
    older.deliveries.map((d) => d.id),
    [3, 2, 1],
  );
  assert.equal(older.before, null);
  const original = await service.projects.timeline(id, 2, 1);
  assert.equal(original.posts[0]?.deliverable, "本文 1");
  assert.equal(original.posts[0]?.review?.evidence, "確認 1");
});
