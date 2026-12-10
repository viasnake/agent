import { api, ApiError } from "./api.js";
import { Icon } from "./icons.js";
import { useNotify } from "./notifications.js";
import type { TimelinePage } from "../src/project-timeline.js";
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { PendingQuestion } from "../src/choices.js";
import { ConversationId, MarkdownText } from "./messages.js";

type AnswerDraft = {
  entryId: number;
  selected: number | "custom" | null;
  answer: string;
  submitting: boolean;
  error: string;
};

// The overview and detail page share one in-memory answer per conversation.
const drafts = new Map<string, AnswerDraft>();
const listeners = new Set<() => void>();
function subscribeDrafts(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function notifyDrafts() {
  for (const listener of listeners) listener();
}
export function clearAnswerDraft(session: string, entryId?: number) {
  if (entryId !== undefined && drafts.get(session)?.entryId !== entryId) return;
  if (drafts.delete(session)) notifyDrafts();
}
export function ProjectAnswer({
  session,
  question,
  busy,
  onAnswer,
}: {
  session: string;
  question: PendingQuestion;
  busy: boolean;
  onAnswer: (value: number | string) => Promise<void>;
}) {
  const group = useId();
  const submitButton = useRef<HTMLButtonElement>(null);
  const stored = useSyncExternalStore(subscribeDrafts, () =>
    drafts.get(session),
  );
  const draft: AnswerDraft =
    stored?.entryId === question.entryId
      ? stored
      : {
          entryId: question.entryId,
          selected: null,
          answer: "",
          submitting: false,
          error: "",
        };
  const { selected, answer, submitting, error } = draft;
  function updateDraft(patch: Partial<Omit<AnswerDraft, "entryId">>) {
    const next = { ...draft, error: "", ...patch };
    drafts.set(session, next);
    notifyDrafts();
    return next;
  }
  const value = selected === "custom" ? answer.trim() : selected;
  const customLabel = question.options.includes("自由回答")
    ? "自分で回答を入力"
    : "自由回答";
  useEffect(() => {
    if (
      error &&
      !busy &&
      !submitting &&
      document.activeElement === document.body
    )
      submitButton.current?.focus({ preventScroll: true });
  }, [error, busy, submitting]);
  return (
    <form
      className="project-answer"
      onSubmit={async (event) => {
        event.preventDefault();
        if (value === null || value === "" || busy || submitting) return;
        const pending = updateDraft({ submitting: true });
        try {
          await onAnswer(value);
          clearAnswerDraft(session, question.entryId);
        } catch (cause) {
          if (drafts.get(session) === pending) {
            updateDraft({
              submitting: false,
              error:
                cause instanceof ApiError
                  ? cause.message
                  : "回答を送信できませんでした。接続を確認してもう一度送信してください。",
            });
          }
        }
      }}
    >
      <fieldset
        disabled={busy || submitting}
        aria-label={question.question}
        aria-describedby={question.context ? group + "-context" : undefined}
      >
        {question.context && (
          <p className="answer-context" id={group + "-context"}>
            {question.context}
          </p>
        )}
        <div className="answer-options">
          {[...question.options, customLabel].map((label, index) => {
            const option = index < question.options.length ? index : "custom";
            const detail =
              option !== "custom" && question.optionDetails?.[index];
            const id = group + "-" + index;
            return (
              <label key={index} className="answer-option">
                <input
                  type="radio"
                  className="radio"
                  name={group}
                  checked={selected === option}
                  aria-labelledby={id}
                  aria-describedby={detail ? id + "-detail" : undefined}
                  onChange={() => updateDraft({ selected: option })}
                />
                <span>
                  <span id={id}>{label}</span>
                  {detail && <small id={id + "-detail"}>{detail}</small>}
                </span>
              </label>
            );
          })}
        </div>
        {selected === "custom" && (
          <textarea
            className="form-control"
            rows={2}
            maxLength={2000}
            aria-label="質問への回答"
            placeholder="回答を入力"
            value={answer}
            onChange={(event) => updateDraft({ answer: event.target.value })}
          />
        )}
      </fieldset>
      {error && (
        <p className="answer-error" role="alert">
          {error}
        </p>
      )}
      <button
        type="submit"
        ref={submitButton}
        className="btn-solid theme-primary btn-sm"
        aria-busy={submitting}
        disabled={busy || submitting || value === null || value === ""}
      >
        {submitting ? "送信中…" : "回答を送信"}
      </button>
    </form>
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
