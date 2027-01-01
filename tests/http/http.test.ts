import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxThinking,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { byteHash } from "../../src/security.js";
import { fixture, answer, call, until } from "../fixtures/support.js";
import { createServer } from "../../src/http/server.js";
import { loadConfig } from "../../src/config/config.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("local endpoint configuration rejects public origins and work preview ports", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-local-config-"));
  const path = join(directory, "config.yaml");
  async function config(origin: string, port = 8080) {
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 2,
        dataRoot: "/mnt/persistent/agent",
        server: { origins: [origin], port },
      }),
    );
    return loadConfig(path);
  }
  try {
    for (const origin of [
      "http://0.0.0.0:8080",
      "http://192.168.1.1:8080",
      "https://agent.example",
      "http://localhost:8080/path",
    ])
      await assert.rejects(config(origin), /loopback browser origins/);
    for (const port of [3000, 3999])
      await assert.rejects(
        config(`http://127.0.0.1:${port}`, port),
        /preview ports/,
      );
  } finally {
    await rm(directory, { recursive: true });
  }
});
test("browser diagnostics preserve the health probe and cannot open an API session", async (t) => {
  await using f = await fixture();
  const app = await createServer(f.service);
  const get = (url: string) =>
    app.inject({ url, headers: { host: "127.0.0.1:8080" } });
  try {
    for (const url of ["/settings", "/sessions", "/terminal", "/app.js"])
      assert.equal((await get(url)).statusCode, 404);
    const root = await get("/");
    assert.equal(root.statusCode, 200);
    assert.match(root.headers["content-type"]!, /^text\/html/);
    assert.match(root.body, /正常稼働中/);
    assert.match(root.body, /使用記録がありません/);
    assert.equal(root.headers["cache-control"], "no-store");
    assert.equal(root.headers["set-cookie"], undefined);
    const nonce = root.body.match(/<style nonce="([^"]+)">/)?.[1];
    assert.ok(nonce);
    const policy = root.headers["content-security-policy"]!;
    assert.match(policy, /default-src 'none'; frame-ancestors 'none'/);
    assert.ok(policy.includes(`style-src 'nonce-${nonce}'`));
    assert.doesNotMatch(root.body, /<script/i);
    const health = await get("/healthz");
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true });
    assert.equal(health.headers["set-cookie"], undefined);
    assert.equal(health.headers["cache-control"], "no-store");
    assert.match(
      health.headers["content-security-policy"]!,
      /default-src 'none'/,
    );
    for (const url of [
      "/api/session",
      "/api/conversations",
      "/api/statistics/usage",
    ]) {
      const blocked = await get(url);
      assert.equal(blocked.statusCode, 403);
      assert.equal(blocked.headers["set-cookie"], undefined);
    }
    t.mock.method(f.service, "healthy", () => false);
    const unavailable = await get("/");
    assert.equal(unavailable.statusCode, 503);
    assert.match(unavailable.body, /サービス異常/);
    assert.doesNotMatch(unavailable.body, /正常稼働中|使用記録がありません/);
    const offline = await get("/healthz");
    assert.equal(offline.statusCode, 503);
    assert.deepEqual(offline.json(), { ok: false });
    for (const site of ["cross-site", "same-site", "same-origin", "none"]) {
      const blocked = await app.inject({
        url: "/api/session",
        headers: {
          host: "127.0.0.1:8080",
          origin: "http://127.0.0.1:8080",
          "sec-fetch-site": site,
        },
      });
      assert.equal(blocked.statusCode, 403);
      assert.equal(blocked.headers["set-cookie"], undefined);
    }
  } finally {
    await app.close();
  }
});

test("explicit editor preparation initializes only the selected session as work", async () => {
  await using f = await fixture();
  const app = await createServer(f.service);
  const host = "127.0.0.1:8080";
  try {
    const auth = await app.inject({
      url: "/api/session",
      headers: { host, origin: "http://" + host },
    });
    const headers = {
      host,
      origin: "http://" + host,
      cookie: auth.headers["set-cookie"]!.toString().split(";")[0]!,
      "x-csrf-token": auth.json().csrf,
    };
    const prepare = (id: string, payload = {}, csrf = true) =>
      app.inject({
        method: "POST",
        url: `/api/conversations/${id}/workspace`,
        payload,
        headers: csrf ? headers : { ...headers, "x-csrf-token": "invalid" },
      });
    const { id } = await f.service.sessions.create(randomUUID(), "Edit");
    const other = await f.service.sessions.create(randomUUID(), "Other");
    assert.equal((await prepare(id, {}, false)).statusCode, 403);
    assert.equal((await prepare(id, { path: "/etc" })).statusCode, 400);
    assert.equal((await prepare(randomUUID())).statusCode, 404);
    assert.equal(
      (await f.service.sessions.conversation(id)).workspaceCreated,
      false,
    );
    assert.deepEqual((await prepare(id)).json(), { id });
    const file = join(
      f.config.dataRoot,
      "work/conversations",
      id,
      "outputs",
      "edit.txt",
    );
    await writeFile(file, "remote edit");
    assert.deepEqual((await prepare(id)).json(), { id });
    assert.equal(
      (await f.service.files.download(id, "outputs/edit.txt")).toString(),
      "remote edit",
    );
    assert.equal(
      (await f.service.sessions.conversation(other.id)).workspaceCreated,
      false,
    );
  } finally {
    await app.close();
  }
});

test("message limits count Unicode scalars and allow UTF-8 and JSON expansion only on send", async (t) => {
  await using f = await fixture();
  const app = await createServer(f.service);
  const host = "127.0.0.1:8080",
    origin = "http://" + host;
  try {
    const session = await app.inject({
      url: "/api/session",
      headers: { host, origin },
    });
    const headers = {
      host,
      origin,
      cookie: session.headers["set-cookie"]!.toString().split(";")[0]!,
      "x-csrf-token": session.json().csrf,
    };
    const id = randomUUID();
    const send = t.mock.method(f.service.admission, "send", async () => ({
      id,
    }));
    const post = (text: string, url = `/api/conversations/${id}/messages`) =>
      app.inject({
        method: "POST",
        url,
        headers,
        payload: {
          requestId: randomUUID(),
          text,
          attachments: ["attachments/文書.csv"],
        },
      });
    for (const text of [
      "あ".repeat(45000),
      '🙂あ\n"'.repeat(16000),
      "🙂".repeat(64000),
      "\u0001".repeat(64000),
    ]) {
      assert.equal((await post(text)).statusCode, 202);
      assert.equal(send.mock.calls.at(-1)!.arguments[2], text);
    }
    const escaped = await app.inject({
      method: "POST",
      url: `/api/conversations/${id}/messages`,
      headers: { ...headers, "content-type": "application/json" },
      payload: JSON.stringify({
        requestId: randomUUID(),
        text: "🙂".repeat(64000),
      }).replaceAll("🙂", "\\ud83d\\ude42"),
    });
    assert.equal(escaped.statusCode, 202);
    assert.equal(send.mock.calls.at(-1)!.arguments[2], "🙂".repeat(64000));
    assert.equal((await post("🙂".repeat(64001))).statusCode, 400);
    assert.equal((await post("\ud800")).statusCode, 400);
    assert.equal(
      (await post("あ".repeat(45000), "/api/conversations")).statusCode,
      413,
    );
    assert.equal(send.mock.callCount(), 5);
  } finally {
    await app.close();
  }
});

test("local automatic session, Host/Origin/CSRF, idempotent requests, attachments, output downloads and bounded pagination", async () => {
  const f = await fixture([
      call("write", { path: "outputs/file.txt", content: "result" }),
      answer("done"),
    ]),
    app = await createServer(f.service);
  const origin = "http://127.0.0.1:8080",
    headers: Record<string, string> = { host: "127.0.0.1:8080", origin };
  try {
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/conversations", headers }))
        .statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: "GET",
          url: "/api/conversations",
          headers: { ...headers, host: "evil.invalid" },
        })
      ).statusCode,
      403,
    );
    const session = await app.inject({
      method: "GET",
      url: "/api/session",
      headers,
    });
    assert.equal(session.statusCode, 200);
    headers.cookie = session.headers["set-cookie"]!.toString().split(";")[0]!;
    headers["x-csrf-token"] = session.json().csrf;
    assert.match(headers.cookie!, /^agent_session=/);
    assert.match(
      session.headers["set-cookie"]!.toString(),
      /HttpOnly.*SameSite=Strict/i,
    );
    const browser = await app.inject({
      method: "POST",
      url: "/api/conversations",
      headers: { ...headers, "sec-fetch-site": "same-origin" },
      payload: { requestId: randomUUID(), title: "blocked" },
    });
    assert.equal(browser.statusCode, 403);
    // Frequent VM probes must not consume any of the 24 desktop sessions.
    for (let i = 0; i < 32; i++) {
      const probe = await app.inject({ url: "/healthz" });
      assert.equal(probe.statusCode, 200);
      assert.equal(probe.headers["set-cookie"], undefined);
    }
    const again = await app.inject({
      method: "GET",
      url: "/api/session",
      headers,
    });
    assert.equal(again.json().csrf, session.json().csrf);
    assert.equal(again.headers["set-cookie"], undefined);
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/conversations",
          headers: { ...headers, origin: "https://evil.invalid" },
          payload: { requestId: randomUUID(), title: "attack" },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/conversations",
          headers: { ...headers, "x-csrf-token": "bad" },
          payload: { requestId: randomUUID(), title: "attack" },
        })
      ).statusCode,
      403,
    );
    const { origin: _origin, ...withoutOrigin } = headers;
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/conversations",
          headers: withoutOrigin,
          payload: { requestId: randomUUID(), title: "attack" },
        })
      ).statusCode,
      403,
    );
    const payload = { requestId: randomUUID(), title: "会話" };
    const created = await app.inject({
        method: "POST",
        url: "/api/conversations",
        headers,
        payload,
      }),
      id = created.json().id;
    assert.equal(created.statusCode, 201);
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/conversations",
      headers,
      payload,
    });
    assert.equal(duplicate.json().id, id);
    const uploadUrl = `/api/conversations/${id}/uploads?requestId=${randomUUID()}`;
    const sendFile = (name: string, data: Buffer) =>
      app.inject({
        method: "POST",
        url: uploadUrl + "&name=" + encodeURIComponent(name),
        headers: { ...headers, "content-type": "application/octet-stream" },
        payload: data,
      });
    assert.equal(
      (await sendFile("../blocked", Buffer.from("a"))).statusCode,
      400,
    );
    const upload = await sendFile("test.csv", Buffer.from("a,b\n1,2\n"));
    assert.equal(upload.statusCode, 201);
    assert.match(upload.json().path, /attachments\//);
    const attachment = await app.inject({
      method: "GET",
      url: `/api/conversations/${id}/download?path=${encodeURIComponent(upload.json().path)}`,
      headers,
    });
    assert.equal(attachment.statusCode, 200);
    assert.equal(attachment.body, "a,b\n1,2\n");
    assert.match(
      attachment.headers["content-disposition"]!.toString(),
      /filename\*=UTF-8''test.csv$/,
    );
    const input = { requestId: randomUUID(), text: "create file" };
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/api/conversations/${id}/messages`,
          headers,
          payload: input,
        })
      ).statusCode,
      202,
    );
    await until(
      async () => (await f.service.sessions.conversation(id)).status === "idle",
    );
    const download = await app.inject({
      method: "GET",
      url: `/api/conversations/${id}/download?path=outputs%2Ffile.txt`,
      headers,
    });
    assert.equal(download.body, "result");
    const previewUrl = `/api/conversations/${id}/download?path=outputs%2Ffile.txt&sha256=${byteHash(download.rawPayload)}`;
    assert.equal(
      (await app.inject({ url: previewUrl, headers })).body,
      "result",
    );
    await writeFile(
      join(f.root, "work/conversations", id, "outputs/file.txt"),
      "updated",
    );
    assert.equal(
      (await app.inject({ url: previewUrl, headers })).statusCode,
      409,
    );
    assert.match(
      download.headers["content-disposition"]!.toString(),
      /^attachment/,
    );
    assert.equal(
      (
        await app.inject({
          method: "GET",
          url: `/api/conversations/${id}/download?path=..%2Fcontrol`,
          headers,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/api/conversations/${id}/messages`,
          headers,
          payload: { requestId: randomUUID(), text: "x".repeat(64001) },
        })
      ).statusCode,
      400,
    );
    assert.equal((await f.service.sessions.list()).length, 1);
    const sessionUrl = `/api/conversations/${id}`;
    for (const path of ["?cursor=bad", "/search?q=create&cursor=bad"]) {
      const response = await app.inject({ url: sessionUrl + path, headers });
      assert.equal(response.statusCode, 400);
    }
    const sessions = await app.inject({ url: "/api/conversations", headers });
    const summary = sessions.json().conversations[0];
    assert.equal(summary.id, id);
    for (const field of ["piId", "requests", "deadlineAt", "skills", "project"])
      assert.ok(!(field in summary));
    assert.equal(
      (
        await app.inject({
          method: "PATCH",
          url: sessionUrl,
          headers: { ...headers, "x-csrf-token": "bad" },
          payload: { title: "blocked" },
        })
      ).statusCode,
      403,
    );
    for (const invalid of [{ title: " " }, {}, { model: "unsupported" }])
      assert.equal(
        (
          await app.inject({
            method: "PATCH",
            url: sessionUrl,
            headers,
            payload: invalid,
          })
        ).statusCode,
        400,
      );
    const renamed = await app.inject({
      method: "PATCH",
      url: sessionUrl,
      headers,
      payload: { title: "  保存する会話  ", pinned: true },
    });
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.json().title, "保存する会話");
    assert.equal(renamed.json().pinned, true);
    const search = await app.inject({
      url: sessionUrl + "/search?q=create",
      headers,
    });
    assert.equal(search.statusCode, 200);
    assert.equal(search.json().matches.length, 1);
    const exported = await app.inject({ url: sessionUrl + "/export", headers });
    assert.equal(exported.statusCode, 200);
    assert.match(
      exported.headers["content-disposition"]!.toString(),
      /^attachment/,
    );
    assert.match(exported.body, /create file/);
    assert.match(exported.body, /保存する会話/);
    for (const deniedHeaders of [
      { ...headers, "x-csrf-token": "bad" },
      { ...headers, origin: "https://evil.invalid" },
    ])
      assert.equal(
        (
          await app.inject({
            method: "DELETE",
            url: sessionUrl,
            headers: deniedHeaders,
          })
        ).statusCode,
        403,
      );
    assert.equal(
      (
        await app.inject({
          method: "DELETE",
          url: sessionUrl,
          headers: { host: headers.host!, origin },
        })
      ).statusCode,
      401,
    );
    assert.equal((await f.service.sessions.list()).length, 1);
    for (let retry = 0; retry < 2; retry++)
      assert.equal(
        (await app.inject({ method: "DELETE", url: sessionUrl, headers }))
          .statusCode,
        200,
      );
    for (const suffix of [
      "",
      "/files",
      "/search?q=create",
      "/export",
      "/download?path=outputs%2Ffile.txt",
      "/events",
      "/images?entry=1&message=0&block=0",
    ])
      assert.equal(
        (await app.inject({ url: sessionUrl + suffix, headers })).statusCode,
        404,
      );
    assert.deepEqual(
      (await app.inject({ url: "/api/conversations", headers })).json()
        .conversations,
      [],
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/conversations",
          headers,
          payload,
        })
      ).statusCode,
      410,
    );
  } finally {
    await app.close();
    await f.service.close();
  }
});

test("VM forwarding enforces browser protections independently of the socket peer", async () => {
  const f = await fixture();
  const origins = [
    "http://127.0.0.1:18080",
    "http://localhost:18080",
    "http://[::1]:18080",
  ];
  const path = join(f.root, "config.yaml");
  await writeFile(
    path,
    JSON.stringify({ schemaVersion: 2, dataRoot: f.root, server: { origins } }),
  );
  f.config.server = (await loadConfig(path)).server;
  const app = await createServer(f.service);
  try {
    await app.listen({ host: f.config.server.host, port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address === "object");
    assert.equal(address.address, "0.0.0.0");
    const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    for (const origin of origins) {
      const session = await app.inject({
        url: "/api/session",
        headers: { host: new URL(origin).host, origin },
      });
      assert.equal(session.statusCode, 200, origin);
    }
    const headers = { host: "127.0.0.1:18080", origin: origins[0]! };
    for (const invalid of [
      { ...headers, host: "127.0.0.1:8080" },
      { ...headers, origin: "http://127.0.0.1:8080" },
      { ...headers, origin: origins[1]! },
    ]) {
      const session = await app.inject({
        url: "/api/session",
        headers: invalid,
      });
      assert.equal(session.statusCode, 403);
    }
    for (const remoteAddress of [
      "10.0.2.2",
      "::ffff:10.0.2.2",
      "192.168.64.1",
      "203.0.113.1",
    ])
      assert.equal(
        (
          await app.inject({
            url: "/api/session",
            headers,
            remoteAddress,
          })
        ).statusCode,
        200,
      );
    assert.equal(
      (
        await app.inject({
          url: "/api/session",
          headers: {
            ...headers,
            host: "evil.invalid",
            "x-forwarded-host": headers.host,
            "x-forwarded-for": "127.0.0.1",
          },
          remoteAddress: "10.0.2.2",
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          url: "/api/session",
          headers: { ...headers, origin: "https://evil.invalid" },
          remoteAddress: "10.0.2.2",
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          url: "/api/session",
          headers: { ...headers, "sec-fetch-site": "cross-site" },
          remoteAddress: "10.0.2.2",
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          url: "/api/conversations",
          method: "POST",
          payload: { requestId: randomUUID(), title: "blocked" },
          headers,
          remoteAddress: "10.0.2.2",
        })
      ).statusCode,
      401,
    );
    const session = await app.inject({
      url: "/api/session",
      headers,
      remoteAddress: "10.0.2.2",
    });
    const cookie = session.headers["set-cookie"]!.toString().split(";")[0]!;
    const payload = { requestId: randomUUID(), title: "forwarded session" };
    const missingCsrf = await app.inject({
      method: "POST",
      url: "/api/conversations",
      headers: { ...headers, cookie },
      payload,
      remoteAddress: "10.0.2.2",
    });
    assert.equal(missingCsrf.statusCode, 403);
    const created = await app.inject({
      method: "POST",
      url: "/api/conversations",
      headers: { ...headers, cookie, "x-csrf-token": session.json().csrf },
      payload,
      remoteAddress: "10.0.2.2",
    });
    assert.equal(created.statusCode, 201);
  } finally {
    await app.close();
    await f.service.close();
  }
});

test("session list follows accepted messages and completed replies, not model or name changes", async () => {
  const gate = Promise.withResolvers<void>();
  await using f = await fixture([
    async () => {
      await gate.promise;
      return fauxAssistantMessage("回答");
    },
  ]);
  const { sessions, admission } = f.service;
  const connection = randomUUID();
  await f.service.saveSettings({
    revision: 0,
    models: [{ id: connection, provider: "openai", key: "test-key" }],
    mcp: [],
    instructions: "",
    limits: { modelRequests: 5, runSeconds: 60, commandSeconds: 10 },
  });
  const app = await createServer(f.service);
  const host = "127.0.0.1:8080",
    origin = "http://" + host;
  try {
    const session = await app.inject({
      url: "/api/session",
      headers: { host, origin },
    });
    const headers = {
      host,
      origin,
      cookie: session.headers["set-cookie"]!.toString().split(";")[0]!,
      "x-csrf-token": session.json().csrf,
    };
    const list = async () => {
      const result = await app.inject({ url: "/api/conversations", headers });
      assert.equal(result.statusCode, 200);
      return result.json().conversations.map((r: { id: string }) => r.id);
    };
    const nextTick = async (id: string) => {
      const { updatedAt } = await sessions.conversation(id);
      await until(async () => Date.now() > updatedAt);
    };
    const { id: a } = await sessions.create(randomUUID(), "A");
    const { id: b } = await sessions.create(randomUUID(), "B");
    assert.deepEqual(await list(), [b, a]);
    await nextTick(b);
    const request = randomUUID();
    await admission.send(a, request, "質問");
    assert.deepEqual(await list(), [a, b]);
    await nextTick(a);
    const { id: c } = await sessions.create(randomUUID(), "C");
    assert.deepEqual(await list(), [c, a, b]);
    await nextTick(c);
    gate.resolve();
    await until(async () => (await sessions.conversation(a)).status === "idle");
    assert.deepEqual(await list(), [a, c, b]);
    await nextTick(a);
    await sessions.rename(b, "改名");
    await sessions.selectModel(b, connection, "gpt-4.1");
    assert.deepEqual(await list(), [a, c, b]);
    assert.deepEqual(
      (await sessions.list()).map((r) => r.id),
      [a, b, c],
    );
    await f.service.deleteConversation(c);
    assert.deepEqual(await list(), [a, b]);
    assert.equal(f.faux.state.callCount, 1);
  } finally {
    gate.resolve();
    await app.close();
  }
});

test("activity is opt-in, redacted, paired by ID across pages and limited to the selected history", async () => {
  await using f = await fixture();
  const app = await createServer(f.service);
  const host = "127.0.0.1:8080";
  try {
    const auth = await app.inject({
      url: "/api/session",
      headers: { host, origin: "http://" + host },
    });
    const headers = {
      host,
      origin: "http://" + host,
      cookie: auth.headers["set-cookie"]!.toString().split(";")[0]!,
      "x-csrf-token": auth.json().csrf,
    };
    const { revision, instructions, limits } = f.service.management();
    await f.service.saveSettings({
      revision,
      instructions,
      limits,
      models: [],
      mcp: [],
      workCredentials: [
        {
          id: randomUUID(),
          name: "Test",
          kind: "env",
          env: { EXAMPLE_VALUE: "private-marker" },
        },
      ],
    });
    const { id } = await f.service.sessions.create(randomUUID(), "History");
    const other = await f.service.sessions.create(randomUUID(), "Other");
    const pi = await f.service.sessions.piConversation(id);
    const write = async (message: Message) => {
      await pi.submit(
        { type: "write", entry: { kind: "test.history", model: [message] } },
        ctx,
      );
      return (await pi.entries({ order: "descending" }, 1, undefined, ctx))
        .items[0]!.id;
    };
    const entry = await write(
      fauxAssistantMessage(
        [
          fauxThinking("private reasoning"),
          fauxToolCall(
            "memory_save",
            { text: "private memory" },
            { id: "memory" },
          ),
          fauxToolCall(
            "bash",
            {
              command:
                "git -C app status --short\nexport MY_TOKEN=private-value\nprintf private-marker",
            },
            { id: "first" },
          ),
          fauxToolCall(
            "bash_start",
            { command: "npm run build" },
            { id: "second" },
          ),
          fauxToolCall(
            "write",
            { path: "report.txt", content: "private file contents" },
            { id: "file" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
    );
    const record = (toolCallId: string, toolName: string, text: string) =>
      write({
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text }],
        isError: false,
        durationMs: 12,
        timestamp: 12345,
      });
    const second = await record(
      "second",
      "bash_start",
      `Command ID: ${randomUUID()}\nState: exited\nExit code: 0\ncomplete`,
    );
    const file = await record("file", "write", "written");
    const first = await record(
      "first",
      "bash",
      "\x1b[32m M src/app.ts\x1b[0m\npassword=private-value\nprivate-marker\n\u202ehidden\r\n" +
        "長".repeat(68000) +
        "last line",
    );
    for (let n = 0; n < 157; n++)
      await pi.submit(
        {
          type: "write",
          entry: {
            kind: "test.history",
            model: [{ role: "user", content: `${n}`, timestamp: 1234 }],
          },
        },
        ctx,
      );
    const url = `/api/conversations/${id}`;
    const latest = await app.inject({ url, headers });
    assert.equal(latest.json().transcript.length, 160);
    assert.equal(latest.json().transcript.at(-1).id, second);
    const older = await app.inject({
      url: `${url}?cursor=${latest.json().cursor}`,
      headers,
    });
    assert.equal(older.json().transcript[0].id, entry);
    assert.deepEqual(
      older
        .json()
        .transcript[0].messages[0].toolCalls.map(
          (item: { detail?: number }) => item.detail,
        ),
      [undefined, 1, 2, 3],
    );
    assert.doesNotMatch(
      latest.body + older.body,
      /private|hidden|src\/app|--short|complete|"reasoning"|argsText/,
    );
    const read = (call: number, result?: number, target = id) =>
      app.inject({
        url:
          `/api/conversations/${target}/activity?entry=${entry}&call=${call}` +
          (result ? `&result=${result}` : ""),
        headers,
      });
    const pending = (await read(1)).json();
    assert.match(pending.command, /^git -C app status --short/);
    assert.equal(pending.output, undefined);
    assert.equal(pending.sessionId, id);
    assert.doesNotMatch(pending.command, /private/);
    const detail = await read(1, first);
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.headers["cache-control"], "no-store");
    assert.doesNotMatch(detail.body, /private|\u202e|\\u001b/);
    assert.match(detail.json().output, /^ M src\/app.ts/);
    assert.match(detail.json().output, /\\u\{202e\}hidden/);
    assert.match(detail.json().output, /（中略）/);
    assert.ok(detail.json().output.length < 64100);
    assert.match(detail.json().output, /last line$/);
    assert.equal(detail.json().durationMs, 12);
    assert.equal(
      (await read(2, second)).json().output,
      "State: exited\nExit code: 0\ncomplete",
    );
    assert.doesNotMatch((await read(3, file)).body, /private|contents/);
    for (const response of [
      await read(0),
      await read(4),
      await read(2, first),
      await read(1, second),
      await read(1, first, other.id),
    ])
      assert.equal(response.statusCode, 404);
    assert.equal((await read(-1)).statusCode, 400);
    assert.equal(
      (
        await app.inject({
          url: `${url}/activity?entry=${entry}&call=`,
          headers,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          url: `${url}/activity?entry=${entry}&call=1`,
          headers: { host },
        })
      ).statusCode,
      403,
    );
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(
      (await f.service.sessions.conversation(id)).workspaceCreated,
      false,
    );
  } finally {
    await app.close();
  }
});
