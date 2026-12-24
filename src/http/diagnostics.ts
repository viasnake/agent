import type {
  ActivityRow,
  RecordedUsage,
  UsagePeriod,
} from "../sessions/usage.js";
import type { Conversation, Interruption } from "../sessions/state.js";

export type Diagnostics = {
  now: number;
  periods: readonly string[];
  days: string;
  period: UsagePeriod;
  healthy: boolean;
  timedOut?: boolean;
  terminal: boolean;
  mcpReady: number;
  mcpErrors: number;
  sessions?: Record<Conversation["status"], number>;
  interruptions: Partial<Record<Interruption, number>>;
  usage?: RecordedUsage;
};

const number = new Intl.NumberFormat("ja-JP");
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});
const maxRows = 100;
const reasons: Record<Interruption, string> = {
  manual: "手動停止",
  restart: "再起動",
  model: "モデル未選択",
  provider: "モデル応答エラー",
  timeout: "時間切れ",
  limit: "上限到達",
  stalled: "進展なし",
  unknown: "不明",
};

function escapeText(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function duration(ms?: number) {
  if (ms === undefined) return "—";
  if (ms < 1000) return `${number.format(Math.round(ms))} ms`;
  return `${number.format(Math.round(ms / 10) / 100)} 秒`;
}

function runtime(data: Diagnostics) {
  const uptime = Math.floor(process.uptime());
  const minutes = Math.floor(uptime / 60);
  const elapsed =
    minutes === 0
      ? `${uptime} 秒`
      : minutes < 60
        ? `${minutes} 分`
        : `${Math.floor(minutes / 60)} 時間 ${minutes % 60} 分`;
  const s = data.sessions;
  const reasonsSummary = (Object.keys(reasons) as Interruption[])
    .filter((key) => data.interruptions[key])
    .map((key) => `${reasons[key]} ${data.interruptions[key]} 件`)
    .join("　");
  return `<details class="service">
    <summary>
      <strong class="${data.healthy ? "ok" : "error"}">${data.healthy ? "正常稼働中" : "サービス異常"}</strong>
      <span>稼働時間　${elapsed}</span>
      ${s ? `<span>実行中　${s.running} 件</span><span>中断　${s.interrupted} 件</span>` : ""}
      <span class="more">サービスの詳細</span>
    </summary>
    <dl class="specs">
      <div><dt>実行環境</dt><dd>Node.js ${process.version} · ${process.platform} / ${process.arch}</dd></div>
      <div><dt>メモリ使用量（RSS）</dt><dd>${number.format(Math.round(process.memoryUsage.rss() / 1048576))} MiB</dd></div>
      <div><dt>ターミナル</dt><dd>${data.terminal ? "接続中" : "未接続"}</dd></div>
      <div><dt>MCP の最終確認結果</dt><dd>成功 ${data.mcpReady} 件　失敗 ${data.mcpErrors} 件</dd></div>
      <div><dt>セッション</dt><dd>${s ? `待機 ${s.idle} 件　停止処理中 ${s.stopping} 件` : "取得できません"}</dd></div>
      <div><dt>接続確認</dt><dd><a href="/healthz">/healthz</a></dd></div>
      ${reasonsSummary ? `<div class="interruptions"><dt>セッションの中断理由</dt><dd>${reasonsSummary}</dd></div>` : ""}
    </dl>
  </details>`;
}

function errors(count: number) {
  return count ? `<span class="error">${number.format(count)}</span>` : "0";
}

function table(
  label: string,
  headings: string[],
  rows: [string, ...string[]][],
) {
  return `<div class="scroll" tabindex="0" role="region" aria-label="${label}の使用状況">
    <table aria-label="${label}の使用状況">
      <thead><tr>${headings.map((title) => `<th scope="col">${title}</th>`).join("")}</tr></thead>
      <tbody>${rows
        .map(
          ([name, ...values]) => `<tr>
        <th scope="row"><bdi>${escapeText(name)}</bdi></th>
        ${values.map((value, i) => `<td data-label="${headings[i + 1]}">${value}</td>`).join("")}
      </tr>`,
        )
        .join("")}</tbody>
    </table>
  </div>`;
}

function activity(
  title: string,
  rows: ActivityRow[],
  time: Intl.DateTimeFormat,
) {
  if (!rows.length) return "";
  const most = rows[0]!.calls;
  return `<section>
    <h3>${title}別<span>${rows.length > maxRows ? `上位 ${maxRows} / ` : ""}${number.format(rows.length)} 種類</span></h3>
    ${table(
      title + "別",
      [
        title + "名",
        "呼び出し",
        "エラー",
        "平均時間",
        "トークン",
        "最終エラー",
      ],
      rows
        .slice(0, maxRows)
        .map((row) => [
          (row.label || row.name).slice(0, 300),
          `<progress aria-hidden="true" value="${row.calls}" max="${most}"></progress>${number.format(row.calls)}`,
          errors(row.errors),
          duration(row.averageDurationMs),
          number.format(row.totalTokens),
          row.lastErrorAt === undefined ? "—" : time.format(row.lastErrorAt),
        ]),
    )}
  </section>`;
}

function statistics(usage: RecordedUsage, timezone: string) {
  const { tools, models, days, total } = usage;
  if (!tools.length && !models.length)
    return `<p class="notice">この期間にはツールやモデルの使用記録がありません。</p>`;
  const time = new Intl.DateTimeFormat("ja-JP", {
    timeZone: timezone,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  function metric(label: string, rows: ActivityRow[]) {
    const calls = rows.reduce((n, row) => n + row.calls, 0);
    const failed = rows.reduce((n, row) => n + row.errors, 0);
    return `<div><dt>${label}呼び出し</dt><dd>${number.format(calls)}</dd>
      <dd>エラー ${errors(failed)} 件</dd></div>`;
  }
  return `<dl class="metrics">
      ${metric("ツール", tools)}${metric("モデル", models)}
      <div><dt>合計トークン</dt><dd>${number.format(total.totalTokens)}</dd>
        <dd>料金 ${total.cost === null ? "—" : usd.format(total.cost)}</dd></div>
    </dl>
    ${activity("ツール", tools, time)}
    ${activity("モデル", models, time)}
    <p class="note">平均時間は所要時間の記録がある呼び出しのみで計算しています。モデルのエラーには中止も含みます。</p>
    <details>
      <summary>トークンの内訳</summary>
      <dl class="tokens">
        <div><dt>入力</dt><dd>${number.format(total.input)}</dd></div>
        <div><dt>出力</dt><dd>${number.format(total.output)}</dd></div>
        <div><dt>キャッシュ読み込み</dt><dd>${number.format(total.cacheRead)}</dd></div>
        <div><dt>キャッシュ書き込み</dt><dd>${number.format(total.cacheWrite)}</dd></div>
      </dl>
    </details>
    <details>
      <summary>日別の使用状況</summary>
      ${table(
        "日別",
        [
          "日付",
          "ツール呼び出し",
          "ツールエラー",
          "モデル呼び出し",
          "トークン",
        ],
        days.map((day) => [
          day.date,
          number.format(day.toolCalls),
          errors(day.toolErrors),
          number.format(day.modelCalls),
          number.format(day.totalTokens),
        ]),
      )}
    </details>`;
}

function report(data: Diagnostics) {
  if (!data.healthy)
    return '<p class="notice error">サービスの異常を検知しました。管理アプリの「仮想マシン」でログを確認してください。</p>';
  if (data.timedOut)
    return '<p class="notice error">集計が時間内に終わりませんでした。どの期間を選んでも、保存済みの履歴全体を確認します。</p>';
  if (!data.usage)
    return '<p class="notice error">使用状況を取得できませんでした。しばらくしてから更新してください。</p>';
  return statistics(data.usage, data.period.timezone);
}

export function diagnosticsPage(data: Diagnostics, css: string, nonce: string) {
  const { days, periods, period } = data;
  const updated = new Intl.DateTimeFormat("ja-JP", {
    timeZone: period.timezone,
    dateStyle: "short",
    timeStyle: "medium",
  }).format(data.now);
  const range =
    period.from === period.to ? period.to : `${period.from} 〜 ${period.to}`;
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>診断と統計 | Agent</title>
<style nonce="${nonce}">${css}</style>
</head>
<body>
<main>
  <header>
    <h1><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M1 12h5l4-9 4 18 4-9h5"/></svg>診断と統計</h1>
    <span>${updated} JST 時点</span>
    <a class="refresh" href="/?days=${days}"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/></svg>更新</a>
  </header>
  ${runtime(data)}
  <div class="range">
    <h2>使用状況</h2>
    <span>${range}（日本時間）</span>
    <nav aria-label="集計期間">${periods.map((d) => `<a href="/?days=${d}"${days === d ? ' aria-current="page"' : ""}>${d === "1" ? "今日" : `${d}日間`}</a>`).join("")}</nav>
  </div>
  <p class="note">削除されていないセッションの利用量を集計します。履歴の要約は呼び出し日時が記録されている分を含みます。</p>
  ${report(data)}
</main>
</body>
</html>`;
}
