// Exercise the HTTP and SSE wire formats with the real desktop decoder.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { get } from "node:http";
import { createInterface } from "node:readline";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { createServer } from "../../src/http/server.js";
import { skillsFixture } from "./skills-fixture.js";
import { answer, call, fixture, until } from "./support.js";

const skills = await skillsFixture();
const model = fauxProvider({
  models: [{ id: "faux-1" }],
  tokenSize: { min: 512, max: 512 },
  tokensPerSecond: 6000,
});
const start = Promise.withResolvers<void>();
const releaseRead = Promise.withResolvers<void>();
const text = "a".repeat(1999) + "🙂" + "x".repeat(15999);
model.setResponses([
  async () => {
    await start.promise;
    return fauxAssistantMessage(
      [
        { type: "text", text: "添付を確認します。" },
        fauxToolCall("read", { path: "attachments/selected.csv" }),
      ],
      { stopReason: "toolUse" },
    );
  },
  () =>
    fauxAssistantMessage(
      fauxToolCall("bash", {
        command: "printf 'example %s\\n' result; exit 7",
      }),
      { stopReason: "toolUse" },
    ),
  () =>
    fauxAssistantMessage(
      fauxToolCall("skill_save", {
        name: "desktop-test",
        content:
          "---\nname: desktop-test\ndescription: Verified instructions\n---\nVerified procedure",
        summary: "手順を整理",
      }),
      { stopReason: "toolUse" },
    ),
  answer(text),
]);

try {
  await using f = await fixture([], {
    root: skills.root,
    skills: skills.loader,
    provider: model.provider,
  });
  // Do not let the read finish until the client can actually observe it.
  const run = f.runner.call.bind(f.runner);
  f.runner.call = async (...args) => {
    if (args[1] === "tool" && args[2].name === "read")
      await releaseRead.promise;
    return run(...args);
  };
  const app = await createServer(f.service);
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const host = "127.0.0.1:8080";
    const origin = "http://" + host;
    const auth = await app.inject({
      url: "/api/session",
      headers: { host, origin },
    });
    const headers = {
      host,
      origin,
      cookie: "agent_session=" + auth.cookies[0]!.value,
      "x-csrf-token": auth.json().csrf,
    };
    const create = { requestId: randomUUID() };
    const createSession = () =>
      app.inject({
        method: "POST",
        url: "/api/conversations",
        headers,
        payload: create,
      });
    const created = await createSession();
    assert.equal(created.statusCode, 201);
    const { id } = created.json();
    assert.equal((await createSession()).json().id, id);
    assert.equal(model.state.callCount, 0);
    const url = "/api/conversations/" + id;
    const selected = await f.service.files.upload(
      id,
      randomUUID(),
      "selected.csv",
      Buffer.from("test"),
    );
    const accepted = await app.inject({
      method: "POST",
      url: url + "/messages",
      headers,
      payload: {
        requestId: randomUUID(),
        text: "選択したファイルを確認",
        attachments: [selected.path],
      },
    });
    assert.equal(accepted.statusCode, 202, accepted.body);
    const subscribe = () =>
      new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
        get(
          address + url + "/events",
          { headers, agent: false, signal: AbortSignal.timeout(15000) },
          resolve,
        ).on("error", reject);
      });
    const stream = await subscribe();
    assert.equal(stream.statusCode, 200);
    console.log(id);
    let complete = false;
    for await (const line of createInterface({ input: stream })) {
      console.log(line);
      if (!line) {
        if (complete) break;
        start.resolve();
      } else if (line.startsWith("data: ")) {
        assert.doesNotMatch(line, /example result|exit 7|Verified procedure/);
        const event = JSON.parse(line.slice(6));
        const progress = event.progress ?? event;
        if (
          progress.tools.some(
            (t: { name: string; status: string }) =>
              t.name === "read" && t.status === "running",
          )
        )
          releaseRead.resolve();
        assert.deepEqual(Object.keys(progress).sort(), [
          "compacting",
          "generating",
          ...("partial" in event ? ["id"] : []),
          ...("note" in progress ? ["note"] : []),
          "partial",
          "tools",
        ]);
        for (const tool of progress.tools)
          assert.deepEqual(Object.keys(tool).sort(), [
            "callId",
            "name",
            "status",
          ]);
        for (const entry of event.transcript ?? []) {
          for (const message of entry.messages) {
            assert.ok(!("reasoning" in message));
            if (message.role === "toolResult")
              assert.equal(message.content, "");
            for (const call of message.toolCalls)
              assert.ok(!("argsText" in call));
          }
        }
        if (
          event.conversation?.status === "idle" &&
          event.conversation.skillNotice
        )
          complete = true;
      }
    }
    stream.destroy();
    assert.ok(complete);
    const final = await app.inject({ url, headers });
    assert.equal(final.statusCode, 200);
    assert.doesNotMatch(
      final.body,
      /example result|exit 7|Verified procedure|argsText|"reasoning"/,
    );
    const { transcript } = final.json();
    let command: number | undefined, result: number | undefined;
    for (const entry of transcript)
      for (const message of entry.messages) {
        for (const call of message.toolCalls) {
          if (call.name === "bash") {
            command = entry.id;
            assert.equal(call.detail, 0);
            result = transcript.find(
              (record: { messages: { toolCallId: string }[] }) =>
                record.messages.some((m) => m.toolCallId === call.id),
            )?.id;
          }
          if (call.name === "skill_save") assert.equal(call.detail, undefined);
        }
      }
    assert.ok(command && result);
    const detail = await app.inject({
      url: `${url}/activity?entry=${command}&call=0&result=${result}`,
      headers,
    });
    assert.equal(detail.statusCode, 200);
    assert.match(detail.json().output, /example result/);
    console.log(detail.body);
    console.log(final.body);

    model.setResponses([
      call("request_user_input", {
        question: "結果をどう使いますか？",
        context: "82 件の結果があります。",
        options: [
          "ここで読む",
          {
            label: "絞り込む",
            description: "列にフィルターを付けます。",
            info: { name: "Excel", detail: ".xlsx" },
          },
        ],
        recommendation: {
          index: 1,
          reason: "項目ごとの比較を希望されています。",
        },
      }),
      call("request_user_input", {
        question: "保存先は？",
        options: ["A", "B"],
      }),
      answer("保存します。"),
    ]);
    const submit = async (path: string, body: object) => {
      const r = await app.inject({
        method: "POST",
        url: url + path,
        headers,
        payload: { requestId: randomUUID(), ...body },
      });
      assert.equal(r.statusCode, 202, r.body);
      await until(
        async () =>
          (await f.service.sessions.conversation(id)).status === "idle",
      );
      const snapshot = await app.inject({ url, headers });
      assert.equal(snapshot.statusCode, 200);
      assert.doesNotMatch(
        snapshot.body,
        /example result|exit 7|Verified procedure|argsText|"reasoning"/,
      );
      return snapshot.json();
    };
    const asked = await submit("/messages", { text: "項目ごとに比較したい" });
    const pending = await subscribe();
    let wire = "";
    for await (const line of createInterface({ input: pending })) {
      wire += line + "\n";
      if (!line) break;
    }
    pending.destroy();
    const next = await submit("/choices", {
      choice: { entryId: asked.question.entryId, option: 1 },
    });
    assert.notEqual(next.question.entryId, asked.question.entryId);
    const finished = await submit("/choices", {
      choice: { entryId: next.question.entryId, answer: "両方" },
    });
    console.log(JSON.stringify([wire, asked, finished]));
  } finally {
    start.resolve();
    releaseRead.resolve();
    await app.close();
  }
} finally {
  await rm(skills.root, { recursive: true, force: true });
}
