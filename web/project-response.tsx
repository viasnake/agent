import type { ComponentProps } from "react";
import { api, ApiError } from "./api.js";
import { Icon } from "./icons.js";
import { useNotify } from "./notifications.js";
import type { ProjectPost, TimelinePage } from "../src/project-timeline.js";
import type { ResultFile } from "../src/projects.js";
import type { Interruption } from "../src/state.js";
import { GitPatch } from "./git-patch.js";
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
export function Disclosure({
  label,
  children,
  className = "",
  ...props
}: ComponentProps<"details"> & { label: ReactNode }) {
  return (
    <details {...props} className={"accordion-item " + className}>
      <summary className="accordion-header gap-3">
        {label}
        <Icon name="chevron" className="accordion-icon" />
      </summary>
      <div className="accordion-body text-break">{children}</div>
    </details>
  );
}

export function ProjectAnswer({
  session,
  question,
  progress,
  busy,
  onAnswer,
}: {
  session: string;
  question: PendingQuestion;
  progress?: string;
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
  const customLabel = "自由回答";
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
      className="d-flex flex-column gap-5 mt-4 align-items-start text-break"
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
        className="w-100 min-w-0"
        disabled={busy || submitting}
        aria-label={question.question}
        aria-describedby={question.context ? group + "-context" : undefined}
      >
        {question.context && (
          <p className="mb-5 fg-2 lh-lg" id={group + "-context"}>
            {question.context}
          </p>
        )}
        {!question.context && progress && progress !== question.question && (
          <div className="accordion accordion-sm mb-4">
            <Disclosure label="ここまでの結果">{progress}</Disclosure>
          </div>
        )}
        <div className="list-group">
          {[...question.options, customLabel].map((label, index) => {
            const option = index < question.options.length ? index : "custom";
            if (option !== "custom" && label === customLabel) return null;
            const detail =
              option !== "custom" && question.optionDetails?.[index];
            const recommendation =
              question.recommendation?.index === index
                ? question.recommendation.reason
                : undefined;
            const id = group + "-" + index;
            return (
              <label
                key={index}
                className={
                  "list-group-item list-group-item-action d-flex gap-4 align-items-start py-4 " +
                  (selected === option ? "bg-muted-primary" : "")
                }
              >
                <input
                  type="radio"
                  className="radio flex-shrink-0 mt-1"
                  name={group}
                  checked={selected === option}
                  aria-labelledby={id}
                  aria-describedby={
                    detail || recommendation ? id + "-detail" : undefined
                  }
                  onChange={() => updateDraft({ selected: option })}
                />
                <span className="min-w-0">
                  <span className="fw-semibold fg-body" id={id}>
                    {label}
                  </span>
                  {recommendation && (
                    <span className="badge badge-subtle theme-primary fg-emphasis-primary ms-3">
                      おすすめ
                    </span>
                  )}
                  {(detail || recommendation) && (
                    <small
                      className="d-block text-sm fg-2 mt-1"
                      id={id + "-detail"}
                    >
                      {detail}
                      {recommendation && recommendation !== detail && (
                        <span> {recommendation}</span>
                      )}
                    </small>
                  )}
                </span>
              </label>
            );
          })}
        </div>
        {selected === "custom" && (
          <textarea
            className="form-control mt-4"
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
        <p className="fg-danger m-0" role="alert">
          {error}
        </p>
      )}
      <button
        type="submit"
        ref={submitButton}
        className="btn-solid theme-primary"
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
  session,
}: Partial<NonNullable<ProjectPost["review"]>> & {
  reasonLabel: string;
  session?: string;
}) {
  return (
    <div className="completion-details d-flex flex-column gap-4">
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
          {sources.map(({ label, quote, entryId, postId }, index) => (
            <blockquote
              className="border-start border-2 border-muted my-3 ps-4"
              key={index}
            >
              <strong>{label}</strong>
              <p>{quote}</p>
              {session && (entryId || postId) && (
                <SourceRecord
                  session={session}
                  entryId={entryId}
                  postId={postId}
                />
              )}
            </blockquote>
          ))}
        </div>
      )}
    </div>
  );
}

export function CompletionDetails({
  review,
  session,
}: Pick<ProjectPost, "review"> & { session: string }) {
  if (!review) return null;
  return (
    <div className="accordion accordion-flush accordion-sm mt-4">
      <Disclosure className="delivered-proof" label="完了報告の詳細">
        <ReportNotes
          session={session}
          {...review}
          reasonLabel="完了と判断した理由"
        />
      </Disclosure>
    </div>
  );
}

export function ProjectDeliverable({
  session,
  text,
  review,
  postId,
  children,
  summary = "文書を読む",
}: {
  session: string;
  text?: string;
  review?: ProjectPost["review"];
  postId?: number;
  summary?: ReactNode;
  children?: (post: ProjectPost) => ReactNode;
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
        else setError("文書の本文を確認できませんでした。");
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setError("文書の本文を読み込めませんでした。");
      });
    return () => abort.abort();
  }, [open, text, loaded, session, postId, attempt]);
  const body = text ?? loaded?.deliverable;
  return (
    <div className="accordion accordion-sm mt-4">
      <Disclosure
        label={
          <>
            <Icon name="file" className="fg-primary" />
            {summary}
          </>
        }
        onToggle={(e) => setOpen(e.currentTarget.open)}
      >
        {open &&
          (body ? (
            <div className="delivered-sheet overflow-auto text-break">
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
                session={session}
                review={review ?? loaded?.review}
              />
              {loaded && children?.(loaded)}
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
      </Disclosure>
    </div>
  );
}

export function interruptionText(cause?: Interruption) {
  const descriptions: Record<Interruption, string> = {
    manual: "作業を停止しました。",
    model: "選択したモデルは現在利用できません。",
    restart: "サービスの再起動で作業が中断しました。",
    provider: "モデルからの応答を取得できませんでした。",
    timeout: "実行時間の上限に達しました。",
    limit: "実行時間またはモデルの呼び出し回数が上限に達しました。",
    stalled: "作業を続けても、新しい結果が得られませんでした。",
    unknown: "作業が中断しました。",
  };
  return descriptions[cause ?? "unknown"];
}

function OutputFile({ session, file }: { session: string; file: ResultFile }) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [patch, setPatch] = useState<string>();
  const query = new URLSearchParams({ path: file.path });
  if (file.sha256) query.set("sha256", file.sha256);
  const url = "/api/conversations/" + session + "/download?" + query;
  const name = file.path.split("/").at(-1)!;
  async function read(preview: boolean) {
    setError("");
    setPending(true);
    try {
      const response = await fetch(url);
      if (!response.ok) {
        setError(
          response.status === 409
            ? "作成後にファイルが更新されています。"
            : response.status === 404
              ? "ファイルが見つかりません。"
              : "ファイルを取得できませんでした。もう一度お試しください。",
        );
        return;
      }
      if (preview) setPatch(await response.text());
      else {
        const link = document.createElement("a");
        link.download = name;
        link.href = URL.createObjectURL(await response.blob());
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      }
    } catch {
      setError("ファイルを読み込めませんでした。接続を確認してください。");
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="result-file mt-4">
      <div className="d-flex flex-wrap align-items-center gap-3">
        <Icon name="file" className="fg-2" />
        <span className="text-break flex-fill">{name}</span>
        {file.base && (
          <button
            type="button"
            className="btn-text theme-primary btn-sm"
            disabled={pending}
            aria-expanded={patch !== undefined}
            onClick={() =>
              patch !== undefined ? setPatch(undefined) : void read(true)
            }
          >
            {patch === undefined ? "差分を見る" : "差分を閉じる"}
          </button>
        )}
        <button
          type="button"
          className="btn-outline theme-secondary btn-sm"
          disabled={pending}
          onClick={() => void read(false)}
        >
          {file.base ? "パッチを保存" : "保存"}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {patch !== undefined && (
        <div className="overflow-auto mt-2">
          <small>
            元のコミット <code>{file.base}</code>
          </small>
          <GitPatch text={patch} showFiles />
        </div>
      )}
    </div>
  );
}
export function ProjectFiles({
  session,
  files,
}: {
  session: string;
  files?: ResultFile[];
}) {
  if (!files?.length) return null;
  return (
    <div>
      <OutputFile session={session} file={files[0]!} key={files[0]!.path} />
      {files.length > 1 && (
        <div className="accordion accordion-sm mt-4">
          <Disclosure label={"ほかの成果（" + (files.length - 1) + "件）"}>
            {files.slice(1).map((file) => (
              <OutputFile key={file.path} session={session} file={file} />
            ))}
          </Disclosure>
        </div>
      )}
    </div>
  );
}

function SourceRecord({
  session,
  entryId,
  postId,
}: {
  session: string;
  entryId?: number;
  postId?: number;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [offset, setOffset] = useState<number | undefined>(0);
  async function read() {
    setBusy(true);
    setError(false);
    const base = "/api/conversations/" + session;
    try {
      if (postId) {
        const page = await api<TimelinePage>(
          base + "/timeline?before=" + (postId + 1) + "&limit=1",
        );
        const post = page.posts[0];
        if (!post || post.id !== postId) throw new Error("Missing post");
        setText([post.text, post.detail].filter(Boolean).join("\n"));
        setOffset(undefined);
      } else {
        const data = await api<{
          records: { output: string; nextOffset?: number }[];
        }>(base + "/project-source?entryId=" + entryId + "&offset=" + offset);
        setText((old) => old + data.records.map((r) => r.output).join("\n"));
        setOffset(data.records.find((r) => r.nextOffset)?.nextOffset);
      }
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="accordion accordion-sm mt-3">
      <Disclosure
        label="元の記録を見る"
        onToggle={(e) => {
          if (e.currentTarget.open && !text && !busy) void read();
        }}
      >
        {text && <pre className="overflow-auto">{text}</pre>}
        {busy ? (
          <span role="status">読み込み中…</span>
        ) : (
          offset !== undefined && (
            <button
              type="button"
              className="btn-text theme-primary btn-sm"
              onClick={() => void read()}
            >
              {error ? "再読み込み" : "続きを見る"}
            </button>
          )
        )}
      </Disclosure>
    </div>
  );
}
