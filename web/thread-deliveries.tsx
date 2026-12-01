import { useEffect, useState } from "react";
import type { FiledPost } from "../src/workspace.js";
import type { TimelinePage } from "../src/project-timeline.js";
import { api } from "./api.js";
import { ProjectDeliverable } from "./project-response.js";
import { PostTime } from "./workspace-list.js";

export function ThreadDeliveries({
  session,
  timeline,
}: {
  session: string;
  timeline: TimelinePage;
}) {
  const [rows, setRows] = useState<FiledPost[]>([]);
  const [limit, setLimit] = useState(12);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const latest = timeline.posts.findLast(
    (post) => !!post.deliverable || !!post.file,
  )?.id;
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void api<FiledPost[]>(
      `/api/conversations/${session}/deliveries`,
      "GET",
      undefined,
      controller.signal,
    )
      .then((items) => {
        if (!controller.signal.aborted) setRows(items);
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setError(
            e instanceof Error ? e.message : "納品履歴を読み込めませんでした",
          );
      });
    return () => controller.abort();
  }, [session, latest, retry]);
  if (!rows.length && !error) return null;
  return (
    <section className="thread-deliveries mb-4" aria-label="納品履歴">
      <h2 className="h5">納品履歴</h2>
      {error && (
        <p role="alert">
          {error}{" "}
          <button
            className="btn-text theme-primary btn-sm"
            onClick={() => setRetry((n) => n + 1)}
          >
            再読み込み
          </button>
        </p>
      )}
      {rows.slice(0, limit).map((row) => (
        <ProjectDeliverable
          key={row.id}
          session={session}
          postId={row.id}
          label={
            <>
              <small>{row.file ? "パッチ" : "文書"}</small>
              <span>{row.text}</span>
              <PostTime at={row.at} />
            </>
          }
        />
      ))}
      {rows.length > limit && (
        <button
          className="btn-text theme-primary btn-sm"
          onClick={() => setLimit((n) => n + 12)}
        >
          以前の納品を表示
        </button>
      )}
    </section>
  );
}
