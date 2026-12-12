import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { chromium } from "playwright";
import {
  fauxAssistantMessage,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { createServer } from "../../src/server.js";
import { fixture, call, answer, until } from "../support.js";

test("one directive starts a project; the portfolio shows work and resumes a decision without opening its thread", async () => {
  const f = await fixture();
  const first = await f.service.create(
    randomUUID(),
    "次回リリースの告知を準備",
    undefined,
    undefined,
    true,
  );
  const report = (s: string) =>
    answer(JSON.stringify({ action: "report", summary: s }));
  f.faux.setResponses([
    call("project_team", {
      revision: 1,
      assignments: [
        { role: "編集", task: "告知の初稿を書く" },
        { role: "校閲", task: "公開条件を確認する" },
      ],
    }),
    report("告知本文の初稿をまとめました。"),
    report("告知の対象と公開範囲を確認しました。"),
    call("project_report", {
      revision: 1,
      stage: "working",
      summary: "初稿と校閲が完了しました。公開範囲の決定後に仕上げます。",
    }),
    call("request_user_input", {
      question: "先行案内はどの利用者に届けますか？",
      options: ["既存ユーザーのみ", "全ユーザー"],
    }),
  ]);
  await f.service.send(
    first.id,
    randomUUID(),
    "公開範囲の選択肢も用意してください",
  );
  await until(
    async () =>
      (await f.service.dashboard()).projects[0]?.status === "decision",
  );
  const complete = await f.service.create(
    randomUUID(),
    "障害後の問い合わせ案内",
    undefined,
    undefined,
    true,
  );
  f.faux.setResponses([
    call("project_report", {
      revision: 1,
      stage: "delivered",
      summary: "問い合わせ窓口と必要な情報を一枚にまとめました。",
      deliverable:
        "### お問い合わせの際に\n請求番号と発行日を添えて、サポート窓口までお知らせください。",
      evidence: "案内に必要な二項目を依頼文と照合",
    }),
    answer(
      '{"verdict":"accept","reason":"請求番号と発行日の記載を確認","quotes":["請求番号と発行日を添えて"]}',
    ),
    answer("納品しました"),
  ]);
  await f.service.send(
    complete.id,
    randomUUID(),
    "請求番号と発行日を添えて問い合わせるよう案内文を書いて",
  );
  await until(async () =>
    (await f.service.dashboard()).projects.some(
      (p) => p.id === complete.id && p.status === "delivered",
    ),
  );
  let release!: () => void,
    started = 0;
  const gate = new Promise<void>((r) => (release = r));
  const role: FauxResponseFactory = async () => {
    started++;
    await gate;
    return fauxAssistantMessage(
      JSON.stringify({
        action: "report",
        summary: "確認結果を進行役に提出しました。",
      }),
    );
  };
  f.faux.setResponses([
    call("project_report", {
      revision: 1,
      stage: "working",
      summary: "原因調査と回帰テストの設計を並行して進めています。",
      nextStep: "一覧が更新されるタイミングを再現テストで確かめます。",
    }),
    call("project_team", {
      revision: 1,
      assignments: [
        { role: "原因調査", task: "一覧の表示処理を調べる" },
        { role: "テスト設計", task: "再現条件を整理する" },
      ],
    }),
    role,
    role,
    call("project_report", {
      revision: 1,
      stage: "delivered",
      summary: "調査結果と再現手順をまとめました。",
      evidence: "両担当の調査報告を照合",
    }),
    answer('{"verdict":"accept","reason":"記録と一致"}'),
    answer("調査を完了しました。"),
  ]);
  const origin = "http://127.0.0.1:3884";
  f.config.server.origins = [origin];
  const app = await createServer(f.service, resolve("dist/web") + "/");
  await app.listen({ host: "127.0.0.1", port: 3884 });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({
      viewport: { width: 1320, height: 900 },
      colorScheme: "light",
    });
    await page.goto(origin);
    await page.getByRole("link", { name: "概要", exact: true }).waitFor();
    await page.getByRole("button", { name: "新しいプロジェクト" }).click();
    await page.getByRole("heading", { name: "何を依頼しますか？" }).waitFor();
    await page
      .locator("#message")
      .fill("保存したパッチが一覧に出ない原因を調べて");
    await page.locator("#send").click();
    await until(async () => started === 2);
    await page
      .getByRole("button", { name: "プロジェクト", exact: true })
      .click();
    await page.getByRole("button", { name: "進行中の1件を見る" }).waitFor();
    await page
      .getByRole("radio", { name: "全ユーザー", exact: true })
      .waitFor();
    const dash = page.locator(".project-dashboard");
    assert.doesNotMatch(await dash.innerText(), /一覧が更新されるタイミング/);
    const questionCard = dash.getByRole("article").filter({
      has: page.getByRole("heading", {
        name: "先行案内はどの利用者に届けますか？",
      }),
    });
    assert.equal(
      await questionCard
        .getByText("告知本文の初稿をまとめました。", { exact: true })
        .isVisible(),
      false,
    );
    assert.equal(
      await questionCard
        .getByText("初稿と校閲が完了しました。公開範囲の決定後に仕上げます。", {
          exact: true,
        })
        .isVisible(),
      false,
    );
    await dash.getByText("文書を読む", { exact: true }).click();
    await dash.getByRole("heading", { name: "お問い合わせの際に" }).waitFor();
    const proof = dash.locator(".delivered-proof");
    const consultedRequest = proof.getByText("請求番号と発行日を添えて", {
      exact: true,
    });
    assert.equal(await consultedRequest.isVisible(), false);
    await proof.locator(":scope > summary").focus();
    await page.keyboard.press("Enter");
    await consultedRequest.waitFor();
    await proof
      .getByText("請求番号と発行日の記載を確認", { exact: true })
      .waitFor();
    await page.getByRole("link", { name: "一覧", exact: true }).click();
    await page.reload();
    const projectList = dash.getByRole("table", { name: "プロジェクト一覧" });
    await projectList
      .getByRole("link", { name: "障害後の問い合わせ案内" })
      .waitFor();
    assert.equal(new URL(page.url()).searchParams.get("projects"), "list");
    assert.equal(await projectList.locator("tbody tr").count(), 3);
    const times = await projectList
      .locator("time")
      .evaluateAll((elements) =>
        elements.map((el) => el.getAttribute("datetime")),
      );
    assert.deepEqual(times, [...times].sort().reverse());
    assert.deepEqual(
      await projectList.getByRole("columnheader").allTextContents(),
      ["プロジェクト名", "状態", "最終更新"],
    );
    const filteredList = new URL(page.url());
    filteredList.search = new URLSearchParams({
      projects: "list",
      filter: "decision",
      q: "告知",
    }).toString();
    await page.goto(filteredList.href);
    await projectList
      .getByRole("link", { name: "次回リリースの告知を準備" })
      .waitFor();
    assert.equal(await projectList.locator("tbody tr").count(), 1);
    assert.equal(
      await dash
        .getByRole("searchbox", { name: "プロジェクトを検索" })
        .inputValue(),
      "告知",
    );
    await dash.getByRole("searchbox", { name: "プロジェクトを検索" }).fill("");
    assert.equal(new URL(page.url()).searchParams.get("projects"), "list");
    await dash.getByRole("button", { name: /^回答待ち 1$/ }).click();
    assert.equal(await projectList.locator("tbody tr").count(), 1);
    await dash.getByRole("button", { name: /^アーカイブ以外 3$/ }).click();
    const search = dash.getByRole("searchbox", { name: "プロジェクトを検索" });
    await search.fill("再現テスト");
    await projectList
      .getByText("原因調査と回帰テストの設計を並行して進めています。")
      .waitFor();
    assert.equal(await projectList.locator("tbody tr").count(), 1);
    await dash.getByRole("button", { name: /^完了 0$/ }).click();
    await dash.getByRole("button", { name: "検索をクリア" }).click();
    await projectList
      .getByRole("link", { name: "障害後の問い合わせ案内" })
      .waitFor();
    assert.equal(await projectList.locator("tbody tr").count(), 1);
    await dash.getByRole("button", { name: /^アーカイブ以外 3$/ }).click();
    for (const width of [320, 390, 1320]) {
      await page.setViewportSize({ width, height: 900 });
      if (width < 768) {
        const states = dash.getByRole("combobox", { name: "表示対象" });
        await states.selectOption("decision");
        assert.equal(await projectList.locator("tbody tr").count(), 1);
        await states.selectOption("all");
      }
      assert.ok(
        await dash.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
    }
    await dash.getByRole("button", { name: /^完了 1$/ }).click();
    await search.fill("問い合わせ");
    await page.waitForURL((url) => url.searchParams.get("q") === "問い合わせ");
    const listUrl = new URL(page.url());
    assert.equal(listUrl.searchParams.get("filter"), "delivered");
    assert.equal(listUrl.searchParams.get("q"), "問い合わせ");
    const deliveredLink = projectList.getByRole("link", {
      name: "障害後の問い合わせ案内",
    });
    await projectList.locator("tbody tr").click();
    const intro = page.getByLabel("プロジェクトの概要");
    await intro.getByText("文書を読む", { exact: true }).click();
    await intro.getByRole("heading", { name: "お問い合わせの際に" }).waitFor();
    await page.goBack();
    await deliveredLink.waitFor();
    assert.equal(page.url(), listUrl.href);
    await until(() =>
      deliveredLink.evaluate((link) => link === document.activeElement),
    );
    assert.equal(await search.inputValue(), "問い合わせ");
    assert.equal(
      await dash
        .getByRole("button", { name: /^完了 1$/ })
        .getAttribute("aria-pressed"),
      "true",
    );
    await page.goForward();
    await intro.waitFor();
    assert.equal(new URL(page.url()).searchParams.get("project"), complete.id);
    await page.reload();
    await page.getByRole("tab", { name: "ファイル", exact: true }).click();
    await page.getByRole("link", { name: "プロジェクト一覧" }).click();
    await deliveredLink.waitFor();
    assert.equal(page.url(), listUrl.href);
    await page.reload();
    await deliveredLink.waitFor();
    assert.equal(await search.inputValue(), "問い合わせ");
    await search.fill("");
    await dash.getByRole("button", { name: /^アーカイブ以外 3$/ }).click();
    await page.getByRole("link", { name: "活動履歴", exact: true }).click();
    let portfolioRequests = 0;
    const dashboardRequests = (url: URL) =>
      url.pathname === "/api/project-dashboard";
    await page.route(dashboardRequests, async (route) => {
      portfolioRequests++;
      await route.abort();
    });
    await page.reload();
    await dash.locator(".recent-posts .post-question").waitFor();
    assert.equal(portfolioRequests, 0);
    await page.unroute(dashboardRequests);
    await dash.locator(".recent-posts .post-start").first().waitFor();
    await page.getByRole("link", { name: "概要", exact: true }).click();
    for (const width of [1320, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(
        await dash.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
    }
    await page.setViewportSize({ width: 1320, height: 900 });
    release();
    await until(
      async () =>
        (await f.service.dashboard()).projects.filter(
          (p) => p.status === "delivered",
        ).length === 2,
    );
    f.faux.setResponses([
      call("project_report", {
        revision: 1,
        stage: "delivered",
        summary: "既存ユーザー向けの案内が完成しました。",
        evidence: "初稿と校閲結果に公開範囲を反映",
      }),
      answer('{"verdict":"accept","reason":"記録と一致"}'),
      answer("案内の準備ができました。"),
    ]);
    const waiting = dash.getByRole("article").filter({
      has: page.getByRole("heading", {
        name: "先行案内はどの利用者に届けますか？",
      }),
    });
    await waiting.getByRole("radio", { name: "自由回答", exact: true }).check();
    await dash
      .getByRole("textbox", { name: "質問への回答" })
      .fill("既存ユーザーのうち試用中の方に先行案内してください");
    await waiting.getByRole("button", { name: "回答を送信" }).click();
    await until(async () =>
      (await f.service.dashboard()).projects.every(
        (p) => p.status === "delivered",
      ),
    );
    await page.getByRole("link", { name: "一覧", exact: true }).click();
    await page.getByRole("button", { name: /完了 3/ }).click();
    await dash
      .getByRole("link", { name: "次回リリースの告知を準備", exact: true })
      .click();
    await page
      .locator("#title")
      .getByText("次回リリースの告知を準備", { exact: true })
      .waitFor();
    const stream = page.getByLabel("進捗の履歴");
    await intro
      .getByText("既存ユーザー向けの案内が完成しました。", { exact: true })
      .waitFor();
    assert.equal(new URL(page.url()).searchParams.get("project"), first.id);
    await page.reload();
    await page.getByRole("button", { name: "作業履歴を見る" }).click();
    await stream
      .locator(".post-decision summary")
      .getByText("既存ユーザーのうち試用中の方に先行案内してください", {
        exact: true,
      })
      .waitFor();
    assert.equal((await f.service.view(first.id)).project?.revision, 1);
    assert.equal(await stream.getByRole("radio").count(), 0);
    await page.getByRole("tab", { name: "会話", exact: true }).click();
    await page.getByText("作業の内訳（2件）", { exact: true }).last().click();
    const assignment = page.locator("details.team-task:visible").filter({
      has: page.locator("summary").filter({ hasText: "告知の初稿を書く" }),
    });
    const memberReport = assignment.getByText(
      "告知本文の初稿をまとめました。",
      { exact: true },
    );
    assert.equal(await memberReport.isVisible(), false);
    await assignment.locator(":scope > summary").press("Enter");
    await memberReport.waitFor();
  } finally {
    release();
    await browser.close();
    await app.close();
    await f.service.close();
  }
});

test("project timeline retains the reader's place, accepts a decision inline and restores progress on reload", async () => {
  const f = await fixture();
  const { id } = await f.service.create(
    randomUUID(),
    "請求書の二重発行を調査",
    undefined,
    undefined,
    true,
  );
  let release!: () => void,
    started = 0;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const trace = "invoice-store.test: INV-0042 duplicate-key on retry";
  const nextStep = "重複した請求書を取り消す前に、対象の一覧を確認します。";
  const specialist: FauxResponseFactory = async (c) => {
    const { role, history } = JSON.parse(String(c.messages.at(-1)!.content));
    started++;
    if (role === "実装担当" && !history.length)
      return fauxAssistantMessage(
        JSON.stringify({
          action: "progress",
          summary: trace,
        }),
      );
    await gate;
    return fauxAssistantMessage(
      JSON.stringify({
        action: "report",
        summary:
          role === "実装担当"
            ? "請求番号を使い、再送しても一件だけ保存する修正案をまとめました。"
            : "連続送信と再試行を再現手順にまとめました。",
      }),
    );
  };
  f.faux.setResponses([
    ...Array.from({ length: 26 }, (_, i) =>
      call("project_report", {
        revision: 1,
        stage: "working",
        summary: `調査対象の帳票を照合しました（${i + 1} 件）。`,
        ...(i === 25 ? { nextStep } : {}),
      }),
    ),
    call("project_team", {
      revision: 1,
      assignments: [
        { role: "実装担当", task: "再送時の保存処理を調査します。" },
        { role: "検証担当", task: "二重発行の再現手順を確認します。" },
      ],
    }),
    specialist,
    specialist,
    specialist,
    call("project_report", {
      revision: 1,
      stage: "working",
      summary:
        "修正案と再現手順が揃いました。既存データの扱いだけ決定が必要です。",
    }),
    call("request_user_input", {
      question: "既に発行した重複分はどう扱いますか？",
      options: ["確認用に一覧を作る", "新規分のみ対応する"],
      recommendation: {
        index: 0,
        reason: "一覧で影響を受けた請求を確認できます。",
      },
    }),
  ]);
  const origin = "http://127.0.0.1:3886";
  f.config.server.origins = [origin];
  const app = await createServer(f.service, resolve("dist/web") + "/");
  await app.listen({ host: "127.0.0.1", port: 3886 });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    await f.service.send(
      id,
      randomUUID(),
      "請求書が二重に発行される原因を調べ、修正案と再現手順を報告してください。",
    );
    await until(async () => started === 3);
    const memberProgress = (await f.service.timeline(id)).posts.find(
      (post) => post.actor === "member" && post.text === trace,
    );
    assert.ok(memberProgress);
    const page = await browser.newPage({
      viewport: { width: 1320, height: 900 },
      colorScheme: "light",
    });
    await page.goto(origin + "/?projects=list");
    await page.getByRole("link", { name: "活動履歴", exact: true }).click();
    const entry = page.locator(
      `.recent-posts [data-post-id="${memberProgress.id}"]`,
    );
    await entry.getByRole("link", { name: "請求書の二重発行を調査" }).waitFor();
    assert.ok(!(await entry.innerText()).includes(trace));
    await entry.locator("summary").press("Enter");
    await entry.getByText(trace, { exact: true }).waitFor();
    assert.match(await entry.innerText(), /実装担当/);
    await page.getByRole("link", { name: "一覧", exact: true }).click();
    await page
      .getByRole("link", { name: "請求書の二重発行を調査", exact: true })
      .click();
    const stream = page.getByLabel("進捗の履歴");
    const overview = page.getByLabel("プロジェクトの概要");
    await overview
      .getByText("調査対象の帳票を照合しました（26 件）。", { exact: true })
      .waitFor();
    assert.ok((await overview.innerText()).includes(nextStep));
    assert.ok(!(await overview.innerText()).includes(trace));
    assert.doesNotMatch(
      await overview.innerText(),
      /進行役|作業担当|レビュー担当|再送時の保存処理を調査します/,
    );
    const firstRequest = overview.getByText("最初の依頼", { exact: true });
    await firstRequest.click();
    await overview
      .locator("p")
      .filter({ hasText: "請求書が二重に発行される原因を調べ" })
      .waitFor();
    assert.equal(await stream.locator(".post-directive").count(), 0);
    await firstRequest.click();
    await page.getByRole("button", { name: "作業履歴を見る" }).click();
    const report = stream.locator(`[data-post-id="${memberProgress.id}"]`);
    await report.locator("summary").waitFor();
    assert.ok(!(await stream.innerText()).includes(trace));
    await report.locator("summary").press("Enter");
    await report.getByText(trace, { exact: true }).waitFor();
    assert.match(await report.innerText(), /実装担当/);
    await report.locator("summary").press("Enter");
    await report.getByText(trace, { exact: true }).waitFor({ state: "hidden" });
    assert.ok(!(await stream.innerText()).includes(trace));
    assert.equal(
      await page
        .getByRole("tab", { name: "進捗" })
        .getAttribute("aria-selected"),
      "true",
    );
    await stream.evaluate((el) => (el.scrollTop = 0));
    const earlier = stream.getByRole("button", {
      name: "以前の履歴を読み込む",
    });
    await page.route("**/timeline?before=*", (route) => route.abort(), {
      times: 1,
    });
    await earlier.click();
    await stream
      .getByRole("alert")
      .filter({
        hasText: "以前の履歴を読み込めませんでした。もう一度お試しください。",
      })
      .waitFor();
    await earlier.click();
    const directive = stream.locator(".post-directive");
    await directive
      .locator("summary")
      .getByText("最初の依頼", { exact: true })
      .waitFor({ state: "attached" });
    assert.equal(await stream.getByRole("alert").count(), 0);
    const before = await stream.evaluate((el) => el.scrollTop);
    assert.ok(before > 0);
    await page.locator("#message").fill("請求番号の範囲も確認してください");
    release();
    const jump = page.getByRole("button", { name: "最新へ" });
    await jump.waitFor();
    await until(
      async () =>
        (await f.service.dashboard()).projects[0]?.status === "decision",
    );
    assert.ok(
      Math.abs((await stream.evaluate((el) => el.scrollTop)) - before) < 5,
    );
    await directive.locator("summary").press("Enter");
    await directive.getByText("あなた", { exact: true }).waitFor();
    await directive.locator("summary").press("Enter");
    await jump.click();
    assert.equal(await stream.getByRole("radio").count(), 0);
    await page.getByRole("button", { name: "現在の状況に戻る" }).click();
    const decide = overview.getByRole("radio", {
      name: "確認用に一覧を作る",
      exact: true,
    });
    await decide.waitFor();
    await overview.getByText("おすすめ", { exact: true }).waitFor();
    await overview
      .getByText("一覧で影響を受けた請求を確認できます。", { exact: true })
      .waitFor();
    assert.equal(await decide.isChecked(), false);
    assert.equal(
      await overview.getByRole("button", { name: "回答を送信" }).isDisabled(),
      true,
    );
    assert.equal(await decide.count(), 1);
    await page
      .locator("#state")
      .getByText("回答待ち", { exact: true })
      .waitFor();
    for (const width of [320, 380, 390, 1320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(
        await page
          .getByRole("tablist", { name: "プロジェクトの内容" })
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        "All project tabs fit the viewport",
      );
      assert.ok(
        await overview.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
    }
    await page.getByRole("tab", { name: "会話", exact: true }).click();
    await page.getByRole("tab", { name: "進捗" }).click();
    assert.equal(
      await page.locator("#message").inputValue(),
      "請求番号の範囲も確認してください",
    );
    f.faux.setResponses([
      call("project_report", {
        revision: 1,
        stage: "delivered",
        summary: "確認対象の一覧と、再送時の修正案をまとめました。",
        evidence: "依頼、担当の報告、公開範囲の回答を照合",
      }),
      answer('{"verdict":"accept","reason":"元の依頼と修正方針が一致"}'),
      answer("報告を提出しました"),
    ]);
    await decide.check();
    await overview.getByRole("button", { name: "回答を送信" }).click();
    await overview
      .getByText("確認対象の一覧と、再送時の修正案をまとめました。", {
        exact: true,
      })
      .waitFor();
    await overview.getByText("経緯を見る", { exact: true }).click();
    const decision = overview.locator(".post-decision");
    const decisionToggle = decision.locator("summary");
    await decisionToggle.waitFor();
    await decisionToggle.press("Enter");
    await decision
      .getByText("既に発行した重複分はどう扱いますか？", { exact: true })
      .waitFor();
    assert.match(await decision.innerText(), /新規分のみ対応する/);
    await page.getByRole("button", { name: "作業履歴を見る" }).click();
    await stream.locator(".post-delivery").waitFor();
    const filter = page.getByLabel("履歴を絞り込む");
    await filter.selectOption("requests");
    await stream.locator(".post-directive").waitFor();
    assert.equal(await stream.locator(".post-progress").count(), 0);
    await filter.selectOption("all");
    assert.equal(await stream.locator(".post-decision").count(), 1);
    await page.reload();
    assert.equal(new URL(page.url()).searchParams.get("project"), id);
    await overview
      .getByText("確認対象の一覧と、再送時の修正案をまとめました。", {
        exact: true,
      })
      .waitFor();
    await page.getByRole("button", { name: "作業履歴を見る" }).click();
    await stream.locator(".post-delivery").waitFor();
    await page.locator("#state").getByText("完了", { exact: true }).waitFor();
    assert.equal(await stream.locator(".post-decision").count(), 1);
    assert.equal(
      await stream
        .getByRole("radio", { name: "確認用に一覧を作る", exact: true })
        .count(),
      0,
    );
  } finally {
    release();
    await browser.close();
    await app.close();
    await f.service.close();
  }
});

test("mobile project questions keep their explanations, errors and unsent answers with the right project", async (t) => {
  const f = await fixture();
  const question = "更新をいつ配信しますか？";
  const context =
    "同じ時間帯に多数の端末を更新すると、現場の負荷が変わります。";
  const label = "部署ごとに分けて配信する";
  const description =
    "最初は経理部だけに配信し、結果を確認した翌日に残りの部署に配信します。";
  const first = await f.service.create(
    randomUUID(),
    "配信計画",
    undefined,
    undefined,
    true,
  );
  const second = await f.service.create(
    randomUUID(),
    "検証環境",
    undefined,
    undefined,
    true,
  );
  t.after(() => f.service.close());
  f.faux.setResponses([
    call("request_user_input", {
      question,
      context,
      options: [{ label, description }, "すべての部署に同時に配信する"],
    }),
  ]);
  await f.service.send(first.id, randomUUID(), "配信計画を作成してください");
  await until(
    async () =>
      (await f.service.view(first.id)).question?.question === question,
  );
  f.faux.setResponses([
    call("request_user_input", {
      question: "どの環境で検証しますか？",
      options: ["共有環境", "専用環境"],
    }),
  ]);
  await f.service.send(second.id, randomUUID(), "検証手順を準備してください");
  await until(async () => !!(await f.service.view(second.id)).question);

  const origin = "http://127.0.0.1:3887";
  f.config.server.origins = [origin];
  const app = await createServer(f.service, resolve("dist/web") + "/");
  await app.listen({ host: "127.0.0.1", port: 3887 });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({
      viewport: { width: 320, height: 760 },
      hasTouch: true,
      colorScheme: "dark",
    });
    await page.goto(origin + "/?projects");
    const cards = page.getByRole("article");
    const distribution = cards.filter({ hasText: question });
    const verification = cards.filter({ hasText: "どの環境で検証しますか？" });
    const freeAnswers = page.getByRole("radio", {
      name: "自由回答",
      exact: true,
    });
    async function expandQuestions() {
      await distribution.waitFor();
      await verification.waitFor();
      const collapsed = cards.locator("details:not([open]) > summary").filter({
        hasText: /更新をいつ配信しますか？|どの環境で検証しますか？/,
      });
      if (await collapsed.count()) await collapsed.press("Enter");
      await freeAnswers.nth(1).waitFor();
      assert.equal(await freeAnswers.count(), 2);
    }
    const option = distribution.getByRole("radio", {
      name: label,
      exact: true,
    });
    const custom = distribution.getByRole("radio", { name: "自由回答" });
    const reply = distribution.getByRole("textbox", { name: "質問への回答" });
    const response = "予備の端末で先に検証し、翌日に全社に配信してください。";
    const submit = distribution.getByRole("button", { name: "回答を送信" });
    const scope = verification.getByRole("radio", {
      name: "専用環境",
      exact: true,
    });
    await distribution.waitFor();
    await verification.waitFor();
    assert.equal(await freeAnswers.count(), 1);
    await expandQuestions();
    await option.waitFor();
    await distribution.getByText(context, { exact: true }).waitFor();
    assert.equal(
      await option.evaluate(
        (input) =>
          document.getElementById(input.getAttribute("aria-describedby") || "")
            ?.textContent,
      ),
      description,
    );
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    );
    assert.equal(await submit.isDisabled(), true);
    await scope.check();
    await distribution.getByText(description, { exact: true }).tap();
    assert.equal(await option.isChecked(), true);
    assert.equal(await scope.isChecked(), true);
    await custom.check();
    await reply.fill(response);

    await distribution
      .getByRole("link", { name: "配信計画", exact: true })
      .click();
    const current = page.getByRole("region", { name: "プロジェクトの概要" });
    const currentReply = current.getByRole("textbox", { name: "質問への回答" });
    await currentReply.waitFor();
    assert.equal(await currentReply.inputValue(), response);
    await current.getByRole("button", { name: "作業履歴を見る" }).click();
    await page.getByRole("tab", { name: "会話", exact: true }).click();
    assert.equal(
      await page.getByRole("radio", { name: label, exact: true }).count(),
      0,
    );
    await page
      .getByRole("button", { name: "進捗で質問に回答", exact: true })
      .click();
    await currentReply.waitFor();
    await until(() =>
      current
        .getByRole("heading", { name: question, exact: true })
        .evaluate((el) => el === document.activeElement),
    );
    assert.equal(await currentReply.inputValue(), response);
    const additional = page.getByRole("button", {
      name: "依頼を変更する",
      exact: true,
    });
    assert.equal(await page.locator("#message").isVisible(), false);
    await additional.click();
    const message = page.locator("#message");
    await message.fill("配信の手順も添えてください");
    assert.ok(
      await message.evaluate((input) => {
        const form = input.closest("form")!;
        return (
          form.scrollWidth <= form.clientWidth &&
          input.clientWidth >= form.clientWidth * 0.9
        );
      }),
      "The mobile composer keeps its full width with a project action and model picker",
    );
    assert.equal(await currentReply.inputValue(), response);
    await page.goBack();
    await expandQuestions();
    await reply.waitFor();
    assert.equal(await reply.inputValue(), response);
    assert.equal(await scope.isChecked(), true);
    await option.check();
    assert.equal(await reply.isVisible(), false);
    await custom.check();
    assert.equal(await reply.inputValue(), response);
    await page.route(
      "**/" + first.id + "/choices",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "一時的に送信できません" },
        }),
      { times: 1 },
    );
    await submit.click();
    await distribution
      .getByRole("alert")
      .filter({ hasText: "一時的に送信できません" })
      .waitFor();
    assert.equal(await verification.getByRole("alert").count(), 0);
    assert.equal(await reply.inputValue(), response);
    assert.equal(await scope.isChecked(), true);
    assert.ok((await f.service.view(first.id)).question);
    f.faux.setResponses([
      call("project_report", {
        revision: 1,
        stage: "delivered",
        summary: "予備端末と本番の配信日を決めました。",
        evidence: "配信先と順序を照合",
      }),
      answer('{"verdict":"accept","reason":"配信順序を確認"}'),
      answer("配信の準備ができました。"),
    ]);
    await submit.click();
    await distribution.waitFor({ state: "detached" });
    assert.equal(await scope.isChecked(), true);
    assert.ok((await f.service.view(second.id)).question);
    const confirmation = page
      .getByRole("status")
      .filter({ hasText: "配信計画" });
    await confirmation.waitFor();
    await until(() =>
      confirmation.evaluate((el) => el === document.activeElement),
    );
    await page.getByRole("link", { name: "配信計画", exact: true }).click();
    await page
      .getByRole("button", { name: "作業履歴を見る", exact: true })
      .click();
    const archive = page.getByLabel("進捗の履歴");
    const decision = archive.locator(".post-decision");
    await decision.locator("summary").click();
    await decision.getByText(question, { exact: true }).waitFor();
    await decision.getByText("あなた", { exact: true }).waitFor();
    const original = archive.locator(".post-question");
    await original.locator("summary").click();
    await original.getByText(response, { exact: true }).waitFor();
    assert.ok((await original.innerText()).includes(description));
  } finally {
    await browser.close();
    await app.close();
  }
});

test("a project directive survives a lost acknowledgement, reload and a stale edit without duplicate admission", async (t) => {
  const ask = () =>
    call("request_user_input", { question: "対象は？", options: ["西", "東"] });
  const f = await fixture([ask()]);
  const { id } = await f.service.create(
    randomUUID(),
    "集計",
    undefined,
    undefined,
    true,
  );
  const origin = "http://127.0.0.1:3889";
  f.config.server.origins = [origin];
  const app = await createServer(f.service, resolve("dist/web") + "/");
  await app.listen({ host: "127.0.0.1", port: 3889 });
  t.after(() => app.close());
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  await page.goto(origin + "/?project=" + id);
  const input = page.locator("#message");
  const send = page.locator("#send");
  const ids: string[] = [];
  await page.route("**/messages", async (route) => {
    ids.push(route.request().postDataJSON().requestId);
    if (ids.length === 1) {
      await route.fetch();
      await route.abort();
    } else await route.continue();
  });
  const text = "東西の結果をまとめる";
  await input.fill(text);
  await send.click();
  const first = async () => (await f.service.view(id)).question;
  await until(async () => !!(await first()));
  await until(async () => (await input.inputValue()) === text);
  await page.reload();
  await input.waitFor();
  assert.equal(await input.inputValue(), text);
  await send.click();
  await until(async () => ids.length === 2);
  assert.equal(ids[0], ids[1]);
  assert.equal((await f.service.view(id)).project?.revision, 1);
  await page.getByRole("button", { name: "依頼を変更する" }).click();
  const kind = page.getByLabel("送信内容の種類");
  assert.equal(await kind.inputValue(), "change");
  await input.fill("集計の条件を変更");
  f.faux.setResponses([ask()]);
  const q = (await first())!;
  await f.service.send(id, randomUUID(), "別の条件を指定", false, [], {
    project: { intent: "change", revision: 1, questionId: q.entryId },
  });
  await until(async () => !!(await first()));
  await page.getByText("現在の依頼に合わせる").waitFor();
  await send.click();
  await page
    .getByText(
      "依頼の状況が変わりました。内容を確認してから送信してください。",
      { exact: true },
    )
    .first()
    .waitFor();
  assert.equal(await input.inputValue(), "集計の条件を変更");
  assert.equal((await f.service.view(id)).project?.revision, 2);
  assert.equal(
    (await f.service.timeline(id)).posts.filter((p) => p.kind === "directive")
      .length,
    2,
  );
});
