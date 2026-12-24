import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { UsageDoc } from "@earendil-works/pi-durable";
import { workFixture } from "../fixtures/parallel-work-fixture.js";
import { fixture, call, answer, until } from "../fixtures/support.js";
import {
  browseProjectSources,
  projectReviewSources,
  type ProjectSource,
} from "../../src/projects/sources.js";
import { beginWork, continueWork } from "../../src/projects/input.js";
import { appendPost, filteredPosts } from "../../src/projects/timeline.js";
import { presentQuestion, questionInput } from "../../src/sessions/choices.js";
import { ProjectDoc, type Member } from "../../src/projects/state.js";

test("the lead delegates competing solutions, specialists investigate and repair against one pinned file and only the selected passing bytes ship", async (t) => {
  const f = await workFixture("high");
  t.after(() => f.service.close());
  let release!: () => void;
  const overlap = new Promise<void>((r) => (release = r)),
    seen = new Set<string>();
  const actual = new Set<string>();
  const worker: FauxResponseFactory = async (context, options) => {
    assert.equal(options?.reasoning, "high");
    const args = JSON.parse(String(context.messages.at(-1)!.content));
    seen.add(args.role);
    if (seen.size === 2) release();
    await overlap;
    const step = (action: Record<string, unknown>) =>
      fauxAssistantMessage(JSON.stringify(action));
    const h = args.history as { action: string; result: string }[];
    const last = h.at(-1);
    if (!last) return step({ action: "list" });
    if (last.action === "list") {
      assert.match(last.result, /app.txt/);
      return step({ action: "read", paths: ["app.txt"] });
    }
    if (last.action === "read") {
      assert.match(last.result, /old/);
      return step({
        action: "check",
        edits: [
          {
            path: "app.txt",
            content: args.role === "A" ? "bad\n" : "new\nB\n",
          },
        ],
      });
    }
    assert.equal(last.action, "check", JSON.stringify(h));
    const checked = JSON.parse(last.result);
    actual.add(String(checked.passed));
    if (!checked.passed)
      return step({
        action: "check",
        edits: [{ path: "app.txt", content: "new\nA\n" }],
      });
    return step({
      action: "report",
      summary: "Independently verified " + args.role,
    });
  };
  const team = {
    revision: 1,
    repository: {
      repo: "repo",
      base: f.plan.base,
      check: "grep -Fx new app.txt",
    },
    assignments: [
      { role: "A", task: "Find and repair the value" },
      { role: "B", task: "Explore and propose an alternative" },
    ],
  };
  const review: FauxResponseFactory = async (context) => {
    const result = context.messages.findLast((m) => m.role === "toolResult")!;
    assert.ok(result.role === "toolResult" && !result.isError);
    const part = result.content[0]!;
    assert.equal(part.type, "text");
    const m = (JSON.parse(part.text) as Member[]).find((x) => x.role === "A")!;
    return fauxAssistantMessage(
      fauxToolCall("project_review", {
        revision: 1,
        member: m.id,
        tree: m.check!.tree,
      }),
      { stopReason: "toolUse" },
    );
  };
  f.faux.setResponses([
    call("project_status", {}),
    call("project_team", team),
    ...Array(9).fill(worker),
    review,
    async (context) => {
      const result = context.messages.findLast((m) => m.role === "toolResult");
      assert.ok(
        result?.role === "toolResult" && result.content[0]?.type === "text",
      );
      const proposal = JSON.parse(result.content[0].text);
      assert.match(proposal.patch, /\+A\n/);
      return fauxAssistantMessage(
        fauxToolCall("project_adopt", {
          revision: 1,
          member: proposal.member,
          tree: proposal.tree,
        }),
        { stopReason: "toolUse" },
      );
    },
    call("project_report", {
      revision: 1,
      stage: "delivered",
      summary: "値を修正しました",
      evidence: "採用した変更が grep -Fx new app.txt に合格",
    }),
    answer('{"verdict":"accept","reason":"記録と一致"}'),
    answer("完了"),
  ]);
  await f.service.admission.send(
    f.id,
    randomUUID(),
    "Find and fix the incorrect value",
  );
  await until(
    async () =>
      (await f.service.sessions.conversation(f.id)).status !== "running",
    30000,
  );
  const view = await f.service.history.view(f.id),
    p = view.project!;
  assert.equal(
    p.status,
    "delivered",
    JSON.stringify(
      view.transcript
        .flatMap((e) => e.messages)
        .map((m) => [m.toolName, m.content.slice(-240)]),
    ),
  );
  const posts = view.timeline!.posts;
  assert.deepEqual(
    posts
      .filter((row) => row.kind === "start")
      .map((p) => p.name)
      .sort(),
    ["A", "B"],
  );
  assert.ok(posts.some((row) => row.kind === "failed" && row.name === "A"));
  assert.equal(posts.filter((row) => row.kind === "passed").length, 2);
  const adopted = p.members.flatMap((m) => m.patch ?? []);
  assert.equal(adopted.length, 1);
  assert.deepEqual(
    posts.find((row) => row.kind === "artifact")?.files,
    adopted,
  );
  assert.equal(posts.at(-1)?.kind, "delivery");
  assert.deepEqual([...actual].sort(), ["false", "true"]);
  assert.equal(p.members.filter((m) => m.check?.passed).length, 2);
  assert.notEqual(p.members[0]!.check!.tree, p.members[1]!.check!.tree);
  assert.deepEqual(posts.at(-1)?.files, adopted);
  assert.match(posts.at(-1)!.files![0]!.sha256!, /^[a-f0-9]{64}$/);
  assert.match(posts.at(-1)!.files![0]!.base!, /^[a-f0-9]{40}$/);
  const patch = await readFile(join(f.repo, "..", adopted[0]!.path), "utf8");
  assert.match(patch, /\+A\n/);
  assert.doesNotMatch(patch, /\+B\n/);
  assert.equal((await f.service.sessions.conversation(f.id)).requests, 16);
  const stats = await f.service.history.usageStatistics({ id: f.id }, ctx);
  assert.equal(
    stats.models.reduce((n, m) => n + m.calls, 0),
    16,
  );
  const pi = await f.service.sessions.piConversation(f.id);
  const ledger = await f.service.harness.snapshot(UsageDoc, pi.id, ctx);
  assert.equal(
    ledger?.models["faux/faux-1"]?.totalTokens,
    stats.total.totalTokens,
  );
  assert.deepEqual(view.usage.total, stats.total);
  const old = p.members[0]!;
  f.faux.setResponses([
    call("project_report", {
      revision: 2,
      intent: "change",
      stage: "delivered",
      summary: "新仕様を確認",
      evidence: "新しい指示の内容を照合",
    }),
    answer('{"verdict":"accept","reason":"記録と一致"}'),
    answer("確認済み"),
  ]);
  await f.service.admission.send(f.id, randomUUID(), "仕様変更です");
  await until(
    async () => (await f.service.sessions.conversation(f.id)).status === "idle",
  );
  assert.equal((await f.service.projects.dashboard()).projects[0]!.revision, 2);
  const revised = (await f.service.history.view(f.id)).project!;
  assert.equal(revised.brief, "Find and fix the incorrect value");
  assert.equal(revised.currentInstruction, "仕様変更です");
  await assert.rejects(
    f.service.team.adopt(
      await f.service.sessions.conversation(f.id),
      { revision: 1, member: old.id, tree: old.check!.tree },
      new AbortController().signal,
    ),
    { statusCode: 409 },
  );
});

test("project decisions resume with existing specialist reports and dashboard state survives reopening", async () => {
  const f = await fixture();
  let service = f.service;
  try {
    const { id } = await service.sessions.create(randomUUID(), "移行");
    await service.sessions.create(randomUUID(), "ordinary");
    f.faux.setResponses([
      call("project_team", {
        revision: 1,
        assignments: [{ role: "調査", task: "現状を要約" }],
      }),
      answer('{"action":"report","summary":"移行に二案あります"}'),
      call("request_user_input", {
        question: "対象の地域を選んでください",
        options: ["東京", "大阪"],
      }),
    ]);
    await service.admission.send(id, randomUUID(), "移行の準備を進めて");
    await until(
      async () =>
        (await service.projects.dashboard()).projects[0]?.status === "decision",
    );
    const row = (await service.history.view(id)).project;
    assert.equal((await service.projects.dashboard()).projects.length, 1);
    assert.equal(row!.members[0]!.status, "reported");
    await service.close();
    const reopened = await fixture([], { root: f.root });
    service = reopened.service;
    const question = (await service.projects.dashboard()).projects[0]!
      .question!;
    assert.equal(
      (await service.projects.timeline(id)).posts.at(-1)?.questionId,
      question.entryId,
    );
    assert.equal(question.entryId, row!.question!.entryId);
    reopened.faux.setResponses([
      call("project_report", {
        revision: 1,
        stage: "delivered",
        summary: "東京を対象に移行計画をまとめました",
        evidence: "担当の調査と地域の回答を反映",
      }),
      answer('{"verdict":"accept","reason":"記録と一致"}'),
      answer("納品しました"),
    ]);
    await service.admission.send(id, randomUUID(), "", false, [], {
      choice: { entryId: question.entryId, option: 0 },
    });
    await until(
      async () =>
        (await service.projects.dashboard()).projects[0]?.status ===
        "delivered",
    );
    assert.equal(
      (await service.history.view(id)).project!.members[0]!.status,
      "reported",
    );
    const posts = (await service.projects.timeline(id)).posts;
    assert.ok(
      posts.some(
        (p) =>
          p.kind === "decision" &&
          p.text.includes("東京") &&
          p.questionId === question.entryId,
      ),
    );
    assert.equal(posts.at(-1)?.kind, "delivery");
  } finally {
    await service.close();
  }
});

test("steering a running team dismisses obsolete work and finishes the new directive without a second user action", async (t) => {
  const f = await fixture();
  let release!: () => void,
    started = 0;
  const gate = new Promise<void>((r) => (release = r));
  t.after(async () => {
    release();
    await f.service.close();
  });
  const late: FauxResponseFactory = async () => {
    started++;
    await gate;
    return fauxAssistantMessage('{"action":"report","summary":"obsolete"}');
  };
  f.faux.setResponses([
    call("project_team", {
      revision: 1,
      assignments: [
        { role: "調査", task: "旧仕様を調査" },
        { role: "検証", task: "旧仕様を検証" },
      ],
    }),
    late,
    late,
    call("project_report", {
      revision: 2,
      stage: "delivered",
      summary: "新しい指示を反映",
      evidence: "対象を新しい仕様に更新",
    }),
    answer('{"verdict":"accept","reason":"記録と一致"}'),
    answer("更新済み"),
  ]);
  const { id } = await f.service.sessions.create(randomUUID(), "変更依頼");
  await f.service.admission.send(id, randomUUID(), "旧仕様の作業を開始");
  await until(async () => started === 2);
  await f.service.admission.send(
    id,
    randomUUID(),
    "新仕様に切り替えてください",
  );
  release();
  await until(
    async () =>
      (await f.service.sessions.conversation(id)).status !== "running",
  );
  const row = (await f.service.history.view(id)).project;
  assert.equal(row!.revision, 2);
  assert.equal(row!.status, "delivered", JSON.stringify(row));
  assert.equal(row!.members.length, 0);
  assert.equal(row!.summary, "新しい指示を反映");
  const pi = (await f.service.harness.conversation(
    (await f.service.sessions.conversation(id)).piId,
    ctx,
  ))!;
  const notes = (await pi.entries({}, 80, undefined, ctx)).items.filter(
    (e) => e.kind === "agent.project-followup",
  );
  assert.equal(notes.length, 0);
  assert.doesNotMatch(
    JSON.stringify((await f.service.history.view(id)).transcript),
    /Agent 自動進行/,
  );
  assert.doesNotMatch(
    (await f.service.history.export(id)).toString(),
    /Agent 自動進行/,
  );
});

test("an unsupported release claim returns to the lead and is corrected before delivery", async (t) => {
  const f = await fixture();
  t.after(() => f.service.close());
  const { id } = await f.service.sessions.create(
    randomUUID(),
    "release handoff",
  );
  const report = (summary: string) =>
    call("project_report", {
      revision: 1,
      stage: "delivered",
      summary: "Release decision is ready",
      deliverable: summary,
      evidence: "Release notes from the directive.",
    });
  const corrected = "Alpha can ship; Beta is on hold until rollback passes.";
  const accepted: FauxResponseFactory = async (context) => {
    const args = JSON.parse(String(context.messages.at(-1)!.content));
    assert.equal(args.proposal.deliverable, corrected);
    const pending = (await f.service.history.view(id)).project;
    assert.equal(pending!.status, "working");
    assert.equal(pending!.assessment!.verdict, "checking");
    return fauxAssistantMessage(
      '{"verdict":"accept","reason":"両方の判定が元の記録と一致","quotes":["Alpha passed 12 checks.","Beta rollback failed."]}',
    );
  };
  f.faux.setResponses([
    report("Beta passed tests and both components can ship."),
    answer(
      '{"verdict":"accept","reason":"Both can ship","quotes":["Beta passed 12 checks"]}',
    ),
    async (context) => {
      const result = context.messages.findLast((m) => m.role === "toolResult");
      assert.ok(
        result?.role === "toolResult" && result.content[0]?.type === "text",
      );
      assert.match(result.content[0].text, /revision_requested/);
      const row = (await f.service.history.view(id)).project;
      assert.equal(row!.assessment!.verdict, "revise");
      assert.notEqual(row!.status, "delivered");
      return fauxAssistantMessage(
        fauxToolCall("project_report", {
          revision: 1,
          stage: "delivered",
          summary: "Release decision is ready",
          deliverable: corrected,
          evidence: "Alpha passed 12 checks; Beta rollback failed.",
        }),
        { stopReason: "toolUse" },
      );
    },
    answer('{"verdict":"accept"'),
    accepted,
    answer("Done"),
  ]);
  await f.service.admission.send(
    id,
    randomUUID(),
    "Alpha passed 12 checks. Beta rollback failed. Publish a release decision for each component.",
  );
  await until(
    async () =>
      (await f.service.sessions.conversation(id)).status !== "running",
  );
  const p = (await f.service.history.view(id)).project;
  assert.ok(p!.deliveryPost);
  const deliveries = (await f.service.projects.timeline(id)).posts.filter(
    (p) => p.kind === "delivery",
  );
  assert.deepEqual(
    deliveries.map((p) => p.deliverable),
    [corrected],
  );
  assert.equal(p!.assessment!.verdict, "accept");
  assert.equal(p!.status, "delivered");
});

test("project posts survive paging, retry, steering and reopening", async () => {
  const f = await fixture();
  let service = f.service;
  const key = randomUUID(),
    directive = "公開前の文案を確認";
  try {
    const { id } = await service.sessions.create(randomUUID(), "案内の準備");
    const normal = await service.sessions.create(randomUUID(), "ordinary");
    f.faux.setResponses([
      call("project_team", {
        revision: 1,
        assignments: [{ role: "編集", task: "案内を作成" }],
      }),
      answer(
        '{"action":"progress","summary":"対象者が二種類いることを確認しました。"}',
      ),
      answer('{"action":"report","summary":"草稿を作成"}'),
      call("request_user_input", {
        question: "誰に公開しますか？",
        options: ["既存", "全員"],
      }),
    ]);
    await service.admission.send(id, key, directive);
    await until(
      async () =>
        (await service.projects.dashboard()).projects[0]?.status === "decision",
    );
    await service.admission.send(id, key, directive);
    const owner = await service.sessions.conversation(id);
    for (let n = 0; n < 52; n++)
      await service.team.progress(owner, {
        revision: 1,
        stage: "working",
        summary: "進捗 " + n,
      });
    const before = (await service.projects.timeline(id)).before!;
    assert.ok(before > 1);
    const first = await service.projects.timeline(id, 2);
    assert.deepEqual(
      first.posts.map((p) => p.text),
      [directive],
    );
    assert.equal((await service.projects.recentPosts()).length, 12);
    await assert.rejects(service.projects.timeline(normal.id), {
      statusCode: 404,
    });
    const other = await service.sessions.create(randomUUID(), "別案件");
    f.faux.setResponses([
      call("project_report", {
        revision: 1,
        intent: "new",
        stage: "working",
        summary: "準備中",
      }),
      call("request_user_input", {
        question: "対象日は？",
        options: ["今日", "明日"],
      }),
    ]);
    await service.admission.send(other.id, randomUUID(), "対象日を相談");
    await until(async () => !!(await service.history.view(other.id)).question);
    assert.ok(
      (await service.projects.recentPosts()).some((p) => p.session === id),
    );
    assert.ok(
      (await service.projects.recentPosts()).some(
        (p) => p.session === other.id,
      ),
    );
    f.faux.setResponses([
      call("project_report", {
        revision: 2,
        intent: "new",
        stage: "working",
        summary: "準備中",
      }),
      call("request_user_input", {
        question: "地域は？",
        options: ["東", "西"],
      }),
    ]);
    await service.admission.send(id, randomUUID(), "別の対象に変更");
    await until(
      async () =>
        (await service.projects.timeline(id)).posts.at(-1)?.text === "地域は？",
    );
    await service.close();
    service = (await fixture([], { root: f.root })).service;
    let page = await service.projects.timeline(id),
      all = page.posts;
    while (page.before) {
      page = await service.projects.timeline(id, page.before);
      all = [...page.posts, ...all];
    }
    assert.deepEqual(
      all.map((p) => p.id),
      all.map((_, i) => i + 1),
    );
    assert.equal(all.filter((p) => p.kind === "directive").length, 2);
    assert.equal(
      all.find((p) => p.actor === "member" && p.kind === "progress")?.text,
      "対象者が二種類いることを確認しました。",
    );
    assert.ok(all.some((p) => p.text === directive && p.revision === 1));
    assert.equal(all.at(-1)?.revision, 2);
    const recent = await service.projects.recentPosts();
    assert.ok(recent.some((p) => p.session === id));
    assert.ok(recent.some((p) => p.session === other.id));
  } finally {
    await service.close();
  }
});

test("new specialist evidence continues an unfinished project; repeated status alone stops it", async (t) => {
  const f = await fixture();
  t.after(() => f.service.close());
  const { id } = await f.service.sessions.create(randomUUID(), "review memo");
  f.faux.setResponses([
    call("project_team", {
      revision: 1,
      assignments: [{ role: "analyst", task: "Read the supplied totals" }],
    }),
    answer(
      '{"action":"report","summary":"The directive records 12 passing cases."}',
    ),
    answer("Analysis is in."),
    call("project_report", {
      revision: 1,
      stage: "delivered",
      summary: "Test results",
      deliverable: "12 cases passed.",
      evidence: "12 in the directive",
    }),
    answer(
      '{"verdict":"accept","reason":"The count matches the directive.","quotes":["12 cases passed."]}',
    ),
    answer("Done"),
  ]);
  await f.service.admission.send(
    id,
    randomUUID(),
    "Write a test memo. 12 cases passed.",
  );
  await until(
    async () =>
      (await f.service.sessions.conversation(id)).status !== "running",
  );
  assert.equal(
    (await f.service.projects.timeline(id)).posts.at(-1)?.deliverable,
    "12 cases passed.",
  );
  const { id: stalled } = await f.service.sessions.create(
    randomUUID(),
    "no results",
  );
  const milestone = () =>
    call("project_report", {
      revision: 1,
      stage: "working",
      summary: "Still planning",
      nextStep: "Look again",
    });
  f.faux.setResponses([
    milestone(),
    answer("Working"),
    milestone(),
    answer("Working"),
  ]);
  await f.service.admission.send(
    stalled,
    randomUUID(),
    "Analyse the supplied document",
  );
  await until(
    async () =>
      (await f.service.sessions.conversation(stalled)).status !== "running",
  );
  const stopped = await f.service.sessions.conversation(stalled);
  assert.equal(stopped.status, "interrupted");
  assert.equal(stopped.interruption, "stalled");
  assert.match(stopped.detail, /新しい作業結果/);
  assert.equal(
    (await f.service.projects.timeline(stalled)).posts.at(-1)?.kind,
    "interrupted",
  );
});

test("a specialist must receive every page before replacing an existing file", async (t) => {
  const f = await workFixture();
  t.after(() => f.service.close());
  const owner = await f.service.sessions.conversation(f.id);
  // Quote-heavy pages also exercise the serialized model context limit.
  const prefix = '"'.repeat(12000),
    tail = "old tail\n";
  await writeFile(join(f.repo, "app.txt"), prefix + tail);
  f.git("add", "app.txt");
  f.git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-qm",
    "long source",
  );
  const edits = [
    { path: "app.txt", content: prefix + "new tail\n" },
    { path: "created.txt", content: "ok" },
  ];
  await f.service.harness.commit(async (tx) => {
    (await tx.doc(ProjectDoc, owner.piId)).revision = 1;
  }, ctx);
  const [member] = await f.service.team.run(
    owner,
    {
      revision: 1,
      repository: {
        repo: "repo",
        base: f.git("rev-parse", "HEAD").trim(),
        check: "grep -q 'new tail' app.txt && test -f created.txt",
      },
      assignments: [{ role: "editor", task: "change the tail" }],
    },
    new AbortController().signal,
    10,
    async (_instructions, prompt) => {
      const { history } = JSON.parse(prompt);
      const last = history.at(-1);
      let action;
      if (!last) action = { action: "read", paths: ["app.txt"] };
      else if (last.action === "read") {
        const [page] = JSON.parse(last.result);
        if (history.length === 1) {
          assert.equal(page.nextOffset, prefix.length);
          assert.equal(page.content, prefix);
        } else assert.equal(page.content, tail);
        action = { action: "check", edits };
      } else if (last.action === "error") {
        assert.match(last.result, /Read the entire file/);
        action = { action: "read", paths: ["app.txt"], offset: prefix.length };
      } else {
        assert.equal(history.length, 4);
        assert.equal(JSON.parse(last.result).passed, true);
        action = { action: "report", summary: "Tail checked" };
      }
      return fauxAssistantMessage(JSON.stringify(action));
    },
  );
  assert.equal(member?.status, "reported");
  assert.equal(member?.check?.passed, true);
});

test("a delivery can cite the tail of an older project record outside the recent history window", async (t) => {
  const f = await fixture();
  t.after(() => f.service.close());
  const { id } = await f.service.sessions.create(randomUUID(), "release");
  const { piId } = await f.service.sessions.conversation(id);
  const quote = "Rollback check failed for Beta.";
  const entryId = await f.service.harness.commit(async (tx) => {
    const entry = await tx.appendEntry(piId, {
      kind: "test.record",
      model: [
        {
          role: "toolResult",
          toolName: "read",
          toolCallId: "check",
          content: [{ type: "text", text: "x".repeat(3000) + quote }],
          isError: false,
          timestamp: Date.now(),
        },
      ],
    });
    for (let n = 0; n < 52; n++)
      await tx.appendEntry(piId, { kind: "test.padding" });
    return entry.id;
  }, ctx);
  const pi = (await f.service.harness.conversation(piId, ctx))!;
  const redact = (s: string) => f.service.redact(s);
  const recent = await projectReviewSources(pi, [], redact);
  assert.equal(
    recent.some((r) => r.entryId === entryId),
    false,
  );
  let page = await browseProjectSources(pi, {}, redact);
  while (!page.records.length && page.before)
    page = await browseProjectSources(pi, { before: page.before }, redact);
  assert.equal(page.records[0]?.entryId, entryId);
  const other = await f.service.sessions.create(randomUUID(), "other");
  const foreign = (await f.service.harness.conversation(
    (await f.service.sessions.conversation(other.id)).piId,
    ctx,
  ))!;
  await assert.rejects(
    projectReviewSources(foreign, [{ entryId, quote }], redact),
    { statusCode: 400 },
  );
  await assert.rejects(
    projectReviewSources(pi, [{ entryId, quote: "passed instead" }], redact),
    { statusCode: 400 },
  );
  f.faux.setResponses([
    call("project_sources", { entryId, offset: 2200 }),
    async (context) => {
      const result = context.messages.findLast((m) => m.role === "toolResult");
      assert.ok(
        result?.role === "toolResult" &&
          !result.isError &&
          result.content[0]?.type === "text",
      );
      assert.ok(
        JSON.parse(result.content[0].text).records[0].output.includes(quote),
      );
      return fauxAssistantMessage(
        fauxToolCall("project_report", {
          revision: 1,
          stage: "delivered",
          summary: "Beta is blocked",
          deliverable: "Hold Beta.",
          evidence: "Rollback log",
          sources: [{ entryId, quote }],
        }),
        { stopReason: "toolUse" },
      );
    },
    async (context) => {
      const { source } = JSON.parse(String(context.messages.at(-1)!.content));
      assert.ok(
        source.records.some(
          (r: ProjectSource) =>
            r.entryId === entryId && r.output.includes(quote),
        ),
      );
      return fauxAssistantMessage(
        JSON.stringify({
          verdict: "accept",
          reason: "Found the original test result.",
          quotes: [quote],
        }),
      );
    },
    answer("Done"),
  ]);
  await f.service.admission.send(
    id,
    randomUUID(),
    "Publish a release decision.",
  );
  await until(
    async () =>
      (await f.service.sessions.conversation(id)).status !== "running",
  );
  const project = (await f.service.history.view(id)).project!;
  assert.equal(project.status, "delivered");
  assert.deepEqual(project.assessment?.sources, [
    { label: `read #${entryId}`, quote },
  ]);
  const delivery = (await f.service.projects.timeline(id)).posts.findLast(
    (post) => post.kind === "delivery",
  );
  assert.deepEqual(delivery?.review, {
    evidence: "Rollback log",
    reason: "Found the original test result.",
    sources: [{ label: `read #${entryId}`, quote, entryId }],
  });
  assert.equal(delivery?.detail, undefined);
});

test("recommendations need a valid index and a reason", () => {
  const ask = (recommendation: unknown) =>
    presentQuestion(
      questionInput.parse({
        question: "対象は？",
        options: ["今月", "前月"],
        recommendation,
      }),
    );
  for (const recommendation of [
    { index: 2, reason: "対象外" },
    { index: -1, reason: "対象外" },
    { index: 0 },
    { index: 1, reason: "  " },
  ])
    assert.equal(ask(recommendation).recommendation, undefined);
  const suggestion = { index: 1, reason: "前月分は集計済みです。" };
  assert.deepEqual(ask(suggestion).recommendation, suggestion);
});

test("a long clarified request keeps the full text and selected paths when delegated", async () => {
  const ask = () =>
    call("request_user_input", {
      question: "Which region?",
      options: ["East", "West"],
    });
  await using f = await fixture([
    ask(),
    call("project_report", {
      revision: 1,
      stage: "working",
      summary: "Checking",
    }),
    ask(),
  ]);
  const { sessions, files, admission, history, team, harness } = f.service;
  const { id } = await sessions.create(randomUUID(), "Long request");
  const owner = await sessions.conversation(id);
  const { path } = await files.upload(
    id,
    randomUUID(),
    "sales.csv",
    Buffer.from("sales"),
  );
  const text = "🙂".repeat(63_999) + "集";
  const wait = () =>
    until(async () => (await sessions.conversation(id)).status !== "running");
  await admission.send(id, randomUUID(), text, false, [path]);
  await wait();
  const choice = {
    entryId: (await history.view(id)).question!.entryId,
    option: 0,
  };
  await admission.send(id, randomUUID(), "", false, [], { choice });
  await wait();
  const initial = await team.read(owner);
  assert.ok(initial.brief.startsWith(text));
  assert.ok(initial.brief.includes(path));
  assert.ok(initial.brief.endsWith("選択：East"));

  // Supplementing an already long instruction cuts into an older surrogate pair.
  const latest = text + "\n" + path;
  await harness.commit(async (tx) => {
    await beginWork(
      tx,
      owner.piId,
      { text: latest, revision: 2 },
      "supplement",
    );
    await continueWork(tx, owner.piId, "West", 2);
  }, ctx);
  const { instruction } = await team.read(owner);
  assert.ok(instruction.isWellFormed() && instruction.length <= 160_000);
  assert.ok(instruction.endsWith(latest + "\nWest"));
});

test("supplements preserve prior findings but require fresh proposals and versioned directives", async (t) => {
  const f = await fixture();
  const s = f.service;
  t.after(() => s.close());
  const { id } = await s.sessions.create(randomUUID(), "検討");
  const owner = await s.sessions.conversation(id);
  const wait = () =>
    until(async () => (await s.sessions.conversation(id)).status !== "running");
  const ask = () =>
    call("request_user_input", {
      question: "どちらの地域ですか？",
      options: ["東", "西"],
    });
  f.faux.setResponses([
    call("project_team", {
      revision: 1,
      assignments: [
        { role: "集計", task: "件数の確認" },
        { role: "集計", task: "金額の確認" },
      ],
    }),
    answer('{"action":"report","summary":"合計12件"}'),
    answer('{"action":"report","summary":"合計1200円"}'),
    call("project_report", {
      stage: "working",
      revision: 1,
      summary: "集計が完了しました。",
    }),
    answer("Working"),
    answer("Working"),
  ]);
  await s.admission.send(id, randomUUID(), "集計してください。");
  await wait();
  const initial = await s.projects.dashboard();
  assert.equal(initial.reset, true);
  assert.equal(initial.projects[0]?.summary, "集計が完了しました。");
  assert.equal(initial.projects[0]?.interruption, "stalled");
  assert.ok(!("members" in initial.projects[0]!));
  assert.deepEqual((await s.projects.dashboard(initial.cursor)).projects, []);
  const key = randomUUID();
  const supplement = () => s.admission.send(id, key, "税込みです。");
  f.faux.setResponses([
    call("project_report", {
      revision: 2,
      intent: "supplement",
      stage: "working",
      summary: "集計が完了しました。",
    }),
    ask(),
  ]);
  await supplement();
  await wait();
  await supplement();
  const p = await s.team.read(owner);
  assert.equal(p.revision, 2);
  assert.equal(p.previousWork?.length, 2);
  assert.equal(p.members.length, 0);
  assert.equal(p.requestPost, 1);
  assert.equal(p.summary, initial.projects[0]?.summary);
  assert.match(p.instruction, /集計してください。\n税込みです。/);
  assert.ok(p.question);
  f.faux.setResponses([
    call("project_report", {
      revision: 3,
      intent: "change",
      stage: "working",
      summary: "国内を集計中",
    }),
    ask(),
  ]);
  await s.admission.send(id, randomUUID(), "国内だけを集計");
  await wait();
  await assert.rejects(
    s.admission.send(id, randomUUID(), "", false, [], {
      choice: { entryId: p.question.entryId, option: 0 },
    }),
    { statusCode: 409 },
  );
  const changed = await s.projects.dashboard(initial.cursor);
  assert.equal(changed.reset, false);
  assert.equal(changed.projects.length, 1);
  assert.equal(changed.projects[0]?.requestPost, 1);
  assert.equal(changed.projects[0]?.summary, "国内を集計中");
  assert.equal(changed.projects[0]?.revision, 3);
  const questionId = changed.projects[0]!.question!.entryId;
  assert.notEqual(questionId, p.question.entryId);
  f.faux.setResponses([
    call("project_report", {
      revision: 4,
      intent: "new",
      stage: "working",
      summary: "準備中",
    }),
    ask(),
  ]);
  await s.admission.send(id, randomUUID(), "別の調査");
  await wait();
  const state = await s.team.read(owner);
  assert.equal(state.brief, "別の調査");
  assert.ok(state.requestPost! > 1);
  const history = await filteredPosts(
    s.harness,
    owner.piId,
    state.lastPost!.id,
    "requests",
    undefined,
    1,
  );
  assert.deepEqual(
    history.posts.map((row) => row.intent),
    ["new", "supplement", "change"],
  );
  f.faux.setResponses([answer("説明のみです。")]);
  await s.admission.send(
    id,
    randomUUID(),
    "これまでの経緯を説明して",
    false,
    [],
    {
      replacesQuestion: state.question!.entryId,
    },
  );
  await wait();
  const past = (await s.projects.dashboard()).projects[0]!;
  assert.equal(past.status, "superseded");
  assert.equal(past.question, undefined);
  assert.equal(past.revision, 4);
  assert.equal((await s.projects.dashboard("expired/0")).reset, true);
  await s.sessions.update(id, { pinned: true });
  assert.equal(
    (await s.projects.dashboard(changed.cursor)).projects[0]?.pinned,
    true,
  );
});

test("filtered history crosses an empty scan window without mixing requests", async (t) => {
  const f = await fixture();
  t.after(() => f.service.close());
  const s = f.service;
  const { id } = await s.sessions.create(randomUUID(), "記録");
  const { piId } = await s.sessions.conversation(id);
  await s.harness.commit(async (tx) => {
    const p = await tx.doc(ProjectDoc, piId);
    p.revision = 1;
    await appendPost(tx, piId, p, {
      kind: "directive",
      actor: "user",
      text: "開始",
      intent: "new",
    });
    for (let n = 0; n < 220; n++)
      await appendPost(tx, piId, p, {
        kind: "progress",
        actor: "lead",
        text: String(n),
      });
  }, ctx);
  const empty = await filteredPosts(s.harness, piId, 221, "requests");
  assert.equal(empty.posts.length, 0);
  assert.ok(empty.before);
  const earlier = await filteredPosts(
    s.harness,
    piId,
    221,
    "requests",
    empty.before,
  );
  assert.deepEqual(
    earlier.posts.map((row) => row.id),
    [1],
  );
  assert.equal(earlier.before, null);
});

test("a session can answer, delegate a clarified request and answer again without reopening the delivery", async () => {
  await using f = await fixture([answer("Two environments.")]);
  const { sessions, admission, history, projects } = f.service;
  const { id } = await sessions.create(randomUUID(), "Migration");
  const wait = async () => {
    await until(
      async () => (await sessions.conversation(id)).status !== "running",
    );
    const view = await history.view(id);
    assert.equal(view.conversation.status, "idle");
    return view;
  };
  await admission.send(id, randomUUID(), "How many environments?");
  assert.equal((await wait()).project, undefined);
  assert.equal(f.faux.state.callCount, 1);
  const owner = await sessions.conversation(id);
  const marker = join(f.root, "work/conversations", id, "marker");
  await writeFile(marker, "original");
  f.faux.setResponses([
    call("project_status", {}),
    call("request_user_input", {
      question: "Which environment?",
      options: ["Staging", "Production"],
    }),
  ]);
  await admission.send(id, randomUUID(), "Prepare a migration checklist.");
  const initial = await wait();
  assert.equal(initial.project, undefined);
  assert.deepEqual((await projects.dashboard()).projects, []);
  f.faux.setResponses([
    call("project_team", {
      revision: 1,
      assignments: [{ role: "reviewer", task: "Check the chosen environment" }],
    }),
    answer('{"action":"report","summary":"Staging"}'),
    call("project_report", {
      revision: 1,
      stage: "delivered",
      summary: "Checklist ready",
      deliverable: "Staging",
      evidence: "Selected environment",
    }),
    answer('{"verdict":"accept","reason":"Staging","quotes":["Staging"]}'),
    answer("Ready."),
  ]);
  const key = randomUUID();
  const choice = { entryId: initial.question!.entryId, option: 0 };
  await admission.send(id, key, "", false, [], { choice });
  const reviewed = await wait();
  assert.equal(reviewed.project?.current, true);
  assert.equal(reviewed.project?.status, "delivered");
  assert.match(
    reviewed.project.brief,
    /Prepare a migration checklist\.\n選択：Staging/,
  );
  assert.equal(reviewed.project.members.length, 1);
  await admission.send(id, key, "", false, [], { choice });
  const before = f.faux.state.callCount;
  f.faux.setResponses([answer("You selected Staging.")]);
  await admission.send(id, randomUUID(), "Why that environment?");
  const after = await wait();
  assert.equal(f.faux.state.callCount, before + 1);
  assert.equal(after.project?.current, false);
  assert.deepEqual(after.timeline, reviewed.timeline);
  assert.equal((await projects.dashboard()).projects[0]?.status, "delivered");
  assert.equal((await sessions.conversation(id)).piId, owner.piId);
  assert.equal(await readFile(marker, "utf8"), "original");
  assert.equal((await sessions.list()).length, 1);
  assert.ok(
    after.transcript.some((entry) =>
      entry.messages.some((m) => m.content === "Two environments."),
    ),
  );
});

test("a stale tool revision cannot start work for a later question", async () => {
  await using f = await fixture([
    call("project_report", {
      revision: 2,
      stage: "working",
      summary: "wrong task",
    }),
    answer("No action."),
  ]);
  const { id } = await f.service.sessions.create(randomUUID(), "Scope");
  await f.service.admission.send(id, randomUUID(), "Explain this change.");
  await until(
    async () =>
      (await f.service.sessions.conversation(id)).status !== "running",
  );
  const view = await f.service.history.view(id);
  assert.equal(view.conversation.status, "idle");
  assert.equal(view.project, undefined);
  assert.equal(f.faux.state.callCount, 2);
});
