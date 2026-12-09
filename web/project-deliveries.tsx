import { useEffect, useState } from "react";
import type { DeliveryPage } from "../src/project-timeline.js";
import { api } from "./api.js";
import { ProjectDeliverable } from "./project-response.js";

const deliveredAt = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "medium",
  timeStyle: "short",
});

export function ProjectDeliveries({
  session,
  deliveryPost,
}: {
  session: string;
  deliveryPost?: number;
}) {
  const [cursors, setCursors] = useState<number[]>([]);
  const [result, setResult] = useState<{
    before?: number;
    page: DeliveryPage;
  }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const before = cursors.at(-1);
  const latestDelivery = before === undefined ? deliveryPost : undefined;
  const page = result?.before === before ? result?.page : undefined;
  useEffect(() => {
    const abort = new AbortController();
    setError("");
    void api<DeliveryPage>(
      `/api/conversations/${session}/deliveries${before === undefined ? "" : `?before=${before}`}`,
      "GET",
      undefined,
      abort.signal,
    )
      .then((page) => {
        if (!abort.signal.aborted) setResult({ before, page });
      })
      .catch((e) => {
        if (!abort.signal.aborted)
          setError(
            e instanceof Error ? e.message : "納品履歴を取得できませんでした",
          );
      });
    return () => abort.abort();
  }, [session, latestDelivery, before, attempt]);
  return (
    <section className="project-delivery-history" aria-label="納品履歴">
      <div className="files-section-heading">
        <h2 className="h5 m-0">納品履歴</h2>
      </div>
      {error && (
        <div role="alert">
          {error}{" "}
          <button
            type="button"
            className="btn-text theme-primary btn-sm"
            onClick={() => setAttempt((n) => n + 1)}
          >
            再試行
          </button>
        </div>
      )}
      {!page && !error && <p role="status">納品履歴を読み込み中…</p>}
      {page && !page.deliveries.length && (
        <p className="files-empty">
          {page.before || before
            ? "この期間に納品された本文はありません。"
            : "本文が納品されると、ここに表示されます。"}
        </p>
      )}
      {page?.deliveries.map((post) => (
        <ProjectDeliverable
          key={post.id}
          session={session}
          postId={post.id}
          summary={
            <span className="delivery-summary text-break">
              <span className="d-block">{post.text}</span>
              <small className="d-block">
                指示 {post.revision} ·{" "}
                <time dateTime={new Date(post.at).toISOString()}>
                  {deliveredAt.format(post.at)}
                </time>
              </small>
            </span>
          }
        />
      ))}
      {(before || page?.before) && (
        <nav aria-label="納品履歴のページ" className="d-flex flex-wrap gap-2">
          <button
            type="button"
            className="btn-outline theme-secondary btn-sm"
            disabled={!before}
            onClick={() => setCursors((prev) => prev.slice(0, -1))}
          >
            新しい履歴
          </button>
          <button
            type="button"
            className="btn-outline theme-secondary btn-sm"
            disabled={!page?.before}
            onClick={() => {
              if (page?.before) setCursors([...cursors, page.before]);
            }}
          >
            古い履歴
          </button>
        </nav>
      )}
    </section>
  );
}
