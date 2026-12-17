// This page never establishes a management session.
const statusLine = document.querySelector<HTMLElement>('[role="status"]')!;
const latency = document.querySelector<HTMLElement>("#latency")!;
const checked = document.querySelector<HTMLElement>("#time")!;
const clock = new Intl.DateTimeFormat("ja-JP", { timeStyle: "medium" });

async function diagnose() {
  if (!document.hidden) {
    const start = performance.now();
    try {
      const response = await fetch("/healthz", {
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(4000),
      });
      const healthy = response.ok && (await response.json()).ok === true;
      latency.textContent = `${Math.round(performance.now() - start)} ms`;
      statusLine.dataset.state = healthy ? "ok" : "error";
      statusLine.textContent = healthy
        ? "サービスは正常に応答しています"
        : "サービスに異常があります";
    } catch {
      latency.textContent = "—";
      statusLine.dataset.state = "error";
      statusLine.textContent = "サービスに接続できません";
    }
    checked.textContent = clock.format(new Date());
  }
  window.setTimeout(diagnose, 15000);
}
void diagnose();
