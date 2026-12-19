import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { ConversationsDoc } from "../../src/sessions/state.js";
import { DeploymentGate } from "../../src/deploy.js";
import { createServer } from "../../src/http/server.js";
import { fixture, until } from "../fixtures/support.js";

const headers = {
  host: "127.0.0.1:8080",
  "sec-fetch-site": "none",
  "sec-fetch-dest": "document",
};

test("diagnostics only render redacted, escaped aggregates for the requested period", async (t) => {
  await using f = await fixture();
  const { id } = await f.service.sessions.create(randomUUID(), "Private title");
  const pi = await f.service.sessions.piConversation(id);
  const other = await f.service.sessions.create(randomUUID(), "Private task");
  await f.service.harness.commit(async (tx) => {
    const record = (await tx.doc(ConversationsDoc)).conversations.find(
      (session) => session.id === other.id,
    )!;
    record.status = "interrupted";
    record.interruption = "timeout";
    record.detail = "Private interruption details";
  }, ctx);
  f.service.mcp.statuses.set("Private MCP", {
    state: "error",
    message: "Private failure details",
    tools: [],
  });
  const app = await createServer(f.service);
  t.after(() => app.close());
  const now = Date.now();
  for (const [days, name] of [
    [0, "mcp_example"],
    [8, "older_tool"],
  ] as const) {
    await pi.submit(
      {
        type: "write",
        entry: {
          kind: ToolResultEntry.kind,
          model: [
            {
              role: "toolResult",
              toolCallId: randomUUID(),
              toolName: name,
              content: [{ type: "text", text: "Private output" }],
              details: { agentMcpToolLabel: "<script>& Cookie: private-token" },
              isError: true,
              timestamp: now - days * 86_400_000,
              durationMs: 750,
            },
          ],
          data: { diagnostics: [] },
        },
      },
      ctx,
    );
  }
  const page = await app.inject({ url: "/", headers });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /&lt;script&gt;&amp; Cookie: \[REDACTED\]/);
  assert.match(page.body, /750 ms/);
  assert.match(page.body, /<dd>料金 \$0\.00<\/dd>/);
  assert.match(page.body, /待機 1 件/);
  assert.match(page.body, /時間切れ 1 件/);
  assert.match(page.body, /失敗 1 件/);
  assert.doesNotMatch(page.body, /private|older_tool|mcp_example|<script/i);
  assert.ok(!page.body.includes(id));
  const month = await app.inject({
    url: "/?days=30",
    headers: { ...headers, "sec-fetch-site": "same-origin" },
  });
  assert.match(month.body, /older_tool/);
  assert.match(month.body, /aria-current="page">30日間/);
  assert.equal(f.faux.state.callCount, 0);
  assert.equal(
    (await f.service.sessions.conversation(id)).workspaceCreated,
    false,
  );
});

test("untrusted requests, probes and invalid filters never start a statistics scan", async (t) => {
  await using f = await fixture();
  const scan = t.mock.method(f.service.history, "usageStatistics");
  const app = await createServer(f.service);
  t.after(() => app.close());
  for (const extra of [
    { host: "bad.invalid" },
    { origin: "http://127.0.0.1:9999" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-dest": "iframe" },
    { "sec-fetch-dest": "empty" },
    { "sec-purpose": "prefetch" },
  ]) {
    const denied = await app.inject({
      url: "/",
      headers: { ...headers, ...extra },
    });
    assert.equal(denied.statusCode, 403);
  }
  for (const url of ["/?days=0", "/?days=7&days=1", "/?other=value"])
    assert.equal((await app.inject({ url, headers })).statusCode, 400);
  await app.inject({ url: "/", method: "HEAD", headers });
  await app.inject({ url: "/healthz", headers });
  assert.equal(scan.mock.callCount(), 0);
});

test("diagnostics participate in deployment draining and recover from a failed scan", async (t) => {
  await using f = await fixture();
  const gate = new DeploymentGate();
  const app = await createServer(f.service, gate);
  t.after(() => app.close());
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const scan = t.mock.method(
    f.service.history,
    "usageStatistics",
    () => pending,
  );
  const get = () => app.inject({ url: "/", headers });
  const first = get();
  await until(async () => scan.mock.callCount() === 1);
  assert.equal(gate.idle, false);
  assert.equal((await get()).statusCode, 429);
  const release = gate.hold()!;
  assert.equal((await get()).statusCode, 503);
  assert.equal(scan.mock.callCount(), 1);
  fail(new Error("private storage details"));
  const failed = await first;
  assert.equal(gate.idle, true);
  assert.match(failed.body, /使用状況を取得できません/);
  assert.doesNotMatch(
    failed.body,
    /private storage details|使用記録がありません/,
  );
  release();
  scan.mock.mockImplementationOnce(async () => {
    throw new DOMException("private details", "TimeoutError");
  });
  const timeout = await get();
  assert.match(timeout.body, /集計が時間内に終わりません/);
  assert.doesNotMatch(timeout.body, /private details/);
  scan.mock.restore();
  assert.match((await get()).body, /使用記録がありません/);
});
