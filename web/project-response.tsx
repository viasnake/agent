import { api, ApiError } from "./api.js";
import { Icon } from "./icons.js";
import { useNotify } from "./notifications.js";
import type { ProjectPost, TimelinePage } from "../src/project-timeline.js";
import type { ProjectRow } from "../src/projects.js";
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

export function ReportNotes({
  evidence,
  reason,
  sources,
  reasonLabel,
}: Partial<NonNullable<ProjectPost["review"]>> & { reasonLabel: string }) {
  return (
    <div className="completion-details">
      {evidence && (
        <div>
          <strong>報告に添えられた説明</strong>
          <p>{evidence}</p>
        </div>
      )}
      {reason && (
        <div>
          <strong>{reasonLabel}</strong>
          <p>{reason}</p>
        </div>
      )}
      {!!sources?.length && (
        <div>
          <strong>参照した記録</strong>
          {sources.map(({ label, quote }, index) => (
            <blockquote className="work-source" key={index}>
              <strong>{label}</strong>
              <p>{quote}</p>
            </blockquote>
          ))}
        </div>
      )}
    </div>
  );
}

export function CompletionDetails({
  detail,
  review,
}: Pick<ProjectPost, "detail" | "review">) {
  if (!detail && !review) return null;
  return (
    <details className="delivered-proof">
      <summary>完了報告の詳細</summary>
      {review ? (
        <ReportNotes {...review} reasonLabel="完了と判断した理由" />
      ) : (
        <div>
          <strong>当時の記録（原文）</strong>
          <p>{detail}</p>
        </div>
      )}
    </details>
  );
}

export function ProjectDeliverable({
  session,
  text,
  detail,
  review,
  postId,
  summary = "納品文書を読む",
}: {
  session: string;
  text?: string;
  detail?: string;
  review?: ProjectPost["review"];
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
      .catch(() => {
        if (!abort.signal.aborted)
          setError("納品文書の本文を読み込めませんでした。");
      });
    return () => abort.abort();
  }, [open, text, loaded, session, postId, attempt]);
  const body = text ?? loaded?.deliverable;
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
            <CompletionDetails
              detail={detail ?? loaded?.detail}
              review={review ?? loaded?.review}
            />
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

export function ProjectPatches({ project }: { project: ProjectRow }) {
  if (project.status !== "delivered") return null;
  const patches = project.members.flatMap(({ id, task, file }) =>
    file ? [{ id, task, file }] : [],
  );
  if (!patches.length) return null;
  const links = patches.map(({ id, task, file }) => (
    <a
      key={id}
      className="work-file"
      href={`/api/conversations/${project.id}/download?path=${encodeURIComponent(file)}`}
    >
      <Icon name="file" />
      {patches.length === 1 ? "パッチを保存" : task + "（パッチを保存）"}
    </a>
  ));
  if (links.length === 1) return links[0];
  return (
    <details className="project-deliverable">
      <summary>
        <Icon name="file" />
        変更パッチ（{links.length}件）
        <Icon name="chevron" />
      </summary>
      {links}
    </details>
  );
}
