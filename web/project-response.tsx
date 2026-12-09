import { api } from "./api.js";
import { Icon } from "./icons.js";
import { useNotify } from "./notifications.js";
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

export function ProjectDeliverable({
  session,
  text,
  detail,
  postId,
  summary = "納品文書を読む",
}: {
  session: string;
  text?: string;
  detail?: string;
  postId?: number;
  summary?: ReactNode;
}) {
  const notify = useNotify();
  const [open, setOpen] = useState(false),
    [attempt, setAttempt] = useState(0),
    [loaded, setLoaded] = useState<TimelinePage["posts"][number]>(),
    [error, setError] = useState("");
  useEffect(() => {
    if (!open || text || loaded || !postId) return;
    const abort = new AbortController();
    setError("");
    void api<TimelinePage>(
      `/api/conversations/${session}/timeline?before=${postId + 1}&limit=1`,
      "GET",
      undefined,
      abort.signal,
    )
      .then((page) => {
        const post = page.posts[0];
        if (abort.signal.aborted) return;
        if (post?.id === postId && post.kind === "delivery" && post.deliverable)
          setLoaded(post);
        else setError("納品文書の本文を確認できませんでした。");
      })
      .catch((cause) => {
        if (!abort.signal.aborted) {
          setError(
            "納品文書の本文を読み込めませんでした。" +
              (cause instanceof Error ? " " + cause.message : ""),
          );
        }
      });
    return () => abort.abort();
  }, [open, text, loaded, session, postId, attempt]);
  const body = text ?? loaded?.deliverable,
    evidence = detail ?? loaded?.detail;
  return (
    <details
      className="project-deliverable"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <Icon name="file" />
        {summary}
        <Icon name="chevron" />
      </summary>
      {open &&
        (body ? (
          <div className="delivered-sheet">
            <button
              type="button"
              className="btn-text theme-secondary btn-sm"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(body);
                  notify("本文を Markdown でコピーしました");
                } catch {
                  notify("本文をコピーできませんでした", true);
                }
              }}
            >
              <Icon name="copy" /> 本文を Markdown でコピー
            </button>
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
        ) : (
          <p role={error ? "alert" : "status"}>
            {error || "本文を読み込み中…"}
            {error && (
              <button
                type="button"
                className="btn-text theme-primary btn-sm"
                onClick={() => setAttempt((n) => n + 1)}
              >
                再試行
              </button>
            )}
          </p>
        ))}
    </details>
  );
}
