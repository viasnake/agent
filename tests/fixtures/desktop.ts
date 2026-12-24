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
import { answer, fixture } from "./support.js";

const skills = await skillsFixture();
const model = fauxProvider({
  models: [{ id: "faux-1" }],
  tokenSize: { min: 512, max: 512 },
  tokensPerSecond: 6000,
});
const start = Promise.withResolvers<void>();
const text = "a".repeat(1999) + "🙂" + "x".repeat(15999);
model.setResponses([
  async () => {
    await start.promise;
    return fauxAssistantMessage(
      fauxToolCall("skill_save", {
        name: "desktop-test",
        content:
          "---\nname: desktop-test\ndescription: Verified instructions\n---\nVerified procedure",
        summary: "手順を整理",
      }),
      { stopReason: "toolUse" },
    );
  },
  answer(text),
]);

try {
  await using f = await fixture([], {
    root: skills.root,
    skills: skills.loader,
    provider: model.provider,
  });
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
    const { id } = await f.service.sessions.create(randomUUID(), "長文テスト");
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
    const stream = await new Promise<import("node:http").IncomingMessage>(
      (resolve, reject) => {
        get(
          address + url + "/events",
          { headers, agent: false, signal: AbortSignal.timeout(15000) },
          resolve,
        ).on("error", reject);
      },
    );
    assert.equal(stream.statusCode, 200);
    console.log(id);
    let complete = false;
    for await (const line of createInterface({ input: stream })) {
      console.log(line);
      if (!line) {
        if (complete) break;
        start.resolve();
      } else if (line.startsWith("data: ")) {
        const event = JSON.parse(line.slice(6));
        if ("partial" in event)
          assert.deepEqual(Object.keys(event).sort(), [
            "compacting",
            "id",
            "partial",
          ]);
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
    console.log(final.body);
  } finally {
    start.resolve();
    await app.close();
  }
} finally {
  await rm(skills.root, { recursive: true, force: true });
}
