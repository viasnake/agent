import { fetchTimelinePost } from "./api.js";
import { Icon } from "./icons.js";
import type { TimelinePage } from "../src/project-timeline.js";
import { useEffect, useState, type ReactNode } from "react";
import type { PendingQuestion } from "../src/choices.js";
import { ConversationId, MarkdownText } from "./messages.js";

export function ProjectAnswer({
  question,
  busy,
  onAnswer,
}: {
  question: PendingQuestion;
  busy: boolean;
  onAnswer: (value: number | string) => void;
}) {
  const [typing, setTyping] = useState(false);
  const [answer, setAnswer] = useState("");
  return (
    <div className="project-answer">
      <div className="post-choices" role="group" aria-label={question.question}>
        {question.options.map((option, index) => (
          <button
            className="btn-outline theme-primary btn-sm"
            disabled={busy}
            key={option}
            onClick={() => onAnswer(index)}
          >
            {option}
          </button>
        ))}
        <button
          className="btn-text theme-secondary btn-sm"
          aria-expanded={typing}
          onClick={() => setTyping(!typing)}
        >
          自由回答
        </button>
      </div>
      {typing && (
        <form
          className="project-reply-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (answer.trim() && !busy) onAnswer(answer.trim());
          }}
        >
          <textarea
            autoFocus
            rows={2}
            maxLength={2000}
            aria-label="質問への回答"
            placeholder="回答を入力"
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
          />
          <button
            className="btn-solid theme-primary btn-sm"
            disabled={busy || !answer.trim()}
          >
            回答を送信
          </button>
        </form>
      )}
    </div>
  );
}

export function PostFile({ session, file }: { session: string; file: string }) {
  return (
    <a
      className="post-file"
      href={`/api/conversations/${session}/download?path=${encodeURIComponent(file)}`}
    >
      <Icon name="file" />
      パッチを保存
    </a>
  );
}

export function ProjectDeliverable({
  session,
  text,
  detail,
  postId,
  label = "本文を読む",
}: {
  session: string;
  text?: string;
  detail?: string;
  postId: number;
  label?: ReactNode;
}) {
  const [open, setOpen] = useState(false),
    [loaded, setLoaded] = useState<TimelinePage["posts"][number]>(),
    [error, setError] = useState("");
  useEffect(() => {
    if (!open || text || loaded) return;
    const abort = new AbortController();
    setError("");
    void fetchTimelinePost(session, postId, abort.signal)
      .then((post) => {
        if (
          (!post.deliverable && !post.file) ||
          (post.kind !== "delivery" && post.kind !== "artifact")
        )
          throw new Error("納品本文を取得できませんでした");
        if (!abort.signal.aborted) setLoaded(post);
      })
      .catch((e) => {
        if (!abort.signal.aborted)
          setError(
            e instanceof Error ? e.message : "納品本文を取得できませんでした",
          );
      });
    return () => abort.abort();
  }, [open, text, loaded, session, postId]);
  const body = text ?? loaded?.deliverable,
    evidence = detail ?? loaded?.detail;
  return (
    <details
      className="project-deliverable"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <Icon name="file" />
        {label}
        <Icon name="chevron" />
      </summary>
      {open &&
        (body ? (
          <DeliveryBody
            session={session}
            postId={postId}
            body={body}
            evidence={evidence}
          />
        ) : loaded ? (
          <div className="py-2">
            <p>{loaded.text}</p>
            {evidence && (
              <details className="post-details">
                <summary>検証記録</summary>
                <pre>{evidence}</pre>
              </details>
            )}
          </div>
        ) : (
          <p role={error ? "alert" : "status"}>
            {error || "本文を読み込み中…"}
          </p>
        ))}
      {open && loaded?.file && (
        <PostFile session={session} file={loaded.file} />
      )}
    </details>
  );
}

export function DeliveryBody({
  session,
  postId,
  body,
  evidence,
}: {
  session: string;
  postId: number;
  body: string;
  evidence?: string;
}) {
  const [download, setDownload] = useState("");
  useEffect(() => {
    const url = URL.createObjectURL(
      new Blob([body], { type: "text/markdown;charset=utf-8" }),
    );
    setDownload(url);
    return () => URL.revokeObjectURL(url);
  }, [body]);
  const firstLine = body.trimStart().split("\n", 1)[0] ?? "";
  const title = firstLine.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  const filename = `納品-${postId}-${Array.from(title).slice(0, 48).join("").trimEnd() || session.slice(0, 8)}.md`;
  return (
    <div className="delivered-sheet">
      {download && (
        <a className="portal-link" href={download} download={filename}>
          <Icon name="down" /> Markdown を保存
        </a>
      )}
      <ConversationId.Provider value={session}>
        <MarkdownText text={body} finalAnswer />
      </ConversationId.Provider>
      {evidence && (
        <details className="delivered-proof">
          <summary>検証記録</summary>
          <p>{evidence}</p>
        </details>
      )}
    </div>
  );
}
