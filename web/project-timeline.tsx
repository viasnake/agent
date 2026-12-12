import { ProjectTeamStatus } from "./project-team.js";
import { ProjectLink } from "./project-link.js";
import {
  CompletionDetails,
  Disclosure,
  ProjectAnswer,
  ProjectDeliverable,
  ProjectFiles,
  interruptionText,
} from "./project-response.js";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react";
import type {
  PortfolioPost,
  ProjectPost,
  TimelinePage,
} from "../src/project-timeline.js";
import type { PendingQuestion } from "../src/choices.js";
import { api, type View } from "./api.js";
import { Icon } from "./icons.js";

const kindLabel = {
  directive: "依頼",
  assignment: "作業を分担",
  start: "作業開始",
  progress: "進捗",
  report: "作業報告",
  passed: "テスト成功",
  failed: "テスト失敗",
  artifact: "変更案を採用",
  review: "完了報告の確認を開始",
  revision: "修正を依頼",
  question: "質問",
  decision: "回答",
  delivery: "完了報告",
  interrupted: "作業を中断",
  resume: "作業を再開",
};
const currentHeading = {
  delivered: "作業結果",
  interrupted: "作業を中断しました",
  working: "作業中です",
  draft: "何を依頼しますか？",
  waiting: "次の指示を待っています",
  decision: "回答待ち",
};
const time = new Intl.DateTimeFormat("ja-JP", {
  hour: "2-digit",
  minute: "2-digit",
});
const date = new Intl.DateTimeFormat("ja-JP", {
  year: "numeric",
  month: "long",
  day: "numeric",
  weekday: "short",
});
function displayText(post: ProjectPost) {
  return post.kind === "decision"
    ? post.text.replace(/^(選択|回答)：/, "")
    : post.text;
}
function Post({
  post,
  session,
  project,
  related,
  task,
}: {
  post: ProjectPost;
  session: string;
  project?: { title: string; onOpen: (id: string) => void };
  related?: ProjectPost;
  task?: string;
}) {
  const [neighbor, setNeighbor] = useState<ProjectPost>();
  const [failed, setFailed] = useState(false);
  // Questions end the run. Only an answer to this exact question can follow it.
  async function loadRelated() {
    if (!post.questionId || related || neighbor) return;
    const expected = post.kind === "decision" ? "question" : "decision";
    const id = post.id + (expected === "question" ? -1 : 1);
    if (id < 1) return;
    setFailed(false);
    try {
      const page = await api<TimelinePage>(
        "/api/conversations/" +
          session +
          "/timeline?before=" +
          (id + 1) +
          "&limit=1",
      );
      const row = page.posts[0];
      if (
        row?.id === id &&
        row.kind === expected &&
        row.questionId === post.questionId
      )
        setNeighbor(row);
    } catch {
      setFailed(true);
    }
  }
  related ??= neighbor;
  const label =
    post.intent === "supplement"
      ? "補足"
      : post.intent === "change"
        ? "依頼の変更"
        : post.kind === "directive" && post.id === post.requestPost
          ? post.id === 1
            ? "最初の依頼"
            : "新しい依頼"
          : kindLabel[post.kind];
  // Tasks, user input and project reports are written for the reader. Worker
  // messages and generated events retain their original wording inside the row.
  const publicText =
    post.kind === "directive" ||
    post.kind === "start" ||
    post.kind === "question" ||
    post.kind === "decision" ||
    post.kind === "delivery" ||
    (post.kind === "progress" && post.actor === "lead");
  const preview = publicText ? displayText(post) : undefined;
  const detailLabel =
    post.kind === "passed" || post.kind === "failed"
      ? "実行コマンドと出力"
      : post.kind === "question"
        ? "質問の補足と選択肢"
        : post.kind === "artifact"
          ? "Git ツリー"
          : "報告の補足";
  return (
    <article
      className={
        "timeline-post accordion accordion-sm accordion-flush text-break post-" +
        post.kind
      }
      data-post-id={post.id}
    >
      {project && (
        <ProjectLink
          className="d-inline-flex gap-2 align-items-center text-decoration-none pt-4 px-4 text-sm"
          id={session}
          onOpen={project.onOpen}
        >
          {project.title}
          <Icon name="right" />
        </ProjectLink>
      )}
      <Disclosure
        className="history-record"
        onToggle={(e) => {
          if (e.currentTarget.open) void loadRelated();
        }}
        label={
          <>
            <time
              className="fg-2 text-xs"
              dateTime={new Date(post.at).toISOString()}
              title={new Date(post.at).toLocaleString("ja-JP")}
            >
              {time.format(post.at)}
            </time>
            <span className="min-w-0 flex-fill">
              {preview && (
                <span className="d-block fg-2 text-xs mb-1">{label}</span>
              )}
              <span className="history-text">{preview || label}</span>
            </span>
          </>
        }
      >
        <div className="history-detail">
          {!publicText && task && (
            <div>
              <strong>対象の作業</strong>
              <p>{task}</p>
            </div>
          )}
          {!publicText && (
            <div>
              {post.actor === "member" && post.kind === "report" && (
                <strong>報告の原文</strong>
              )}
              {post.actor === "member" && post.kind === "progress" && (
                <strong>作業中のメモ</strong>
              )}
              <p>{post.text}</p>
            </div>
          )}
          {(post.name || post.actor === "user") && (
            <div className="d-flex gap-3 flex-wrap mb-2 text-xs fg-2">
              {post.actor === "user" ? (
                "あなた"
              ) : (
                <>
                  <span>担当</span>
                  <span>{post.name}</span>
                </>
              )}
            </div>
          )}
          {failed && !related && (
            <button
              className="btn-text theme-primary btn-sm"
              onClick={() => void loadRelated()}
            >
              質問と回答を再読み込み
            </button>
          )}
          {related && (
            <div>
              <strong>{kindLabel[related.kind]}</strong>
              <p>{displayText(related)}</p>
              {related.kind === "question" && related.detail && (
                <p>{related.detail}</p>
              )}
            </div>
          )}
          {post.kind === "delivery" && !post.deliverable && (
            <CompletionDetails session={session} review={post.review} />
          )}
          {post.detail && (
            <div>
              <strong>{detailLabel}</strong>
              {post.kind === "passed" || post.kind === "failed" ? (
                <pre className="bg-1 rounded p-4">{post.detail}</pre>
              ) : post.kind === "artifact" ? (
                <p>
                  <code>{post.detail}</code>
                </p>
              ) : (
                <p>{post.detail}</p>
              )}
            </div>
          )}
          {post.deliverable && (
            <ProjectDeliverable
              session={session}
              text={post.deliverable}
              review={post.review}
            />
          )}
          <ProjectFiles session={session} files={post.files} />
        </div>
      </Disclosure>
    </article>
  );
}
export function RecentPosts({
  posts,
  onOpen,
}: {
  posts: PortfolioPost[];
  onOpen: (id: string) => void;
}) {
  if (!posts.length)
    return <p className="fg-2 text-center py-7">活動履歴はまだありません。</p>;
  const tasks = new Map<string, string>();
  for (const { post, session } of posts) {
    if (post.kind === "start" && post.memberId)
      tasks.set(session + ":" + post.memberId, post.text);
  }
  return (
    <div className="recent-posts">
      {posts.map(({ session, title, post }, i) => (
        <Fragment key={session + "-" + post.id}>
          {(!i ||
            date.format(post.at) !== date.format(posts[i - 1]!.post.at)) && (
            <div className="text-sm fw-semibold fg-2 mt-5 mb-3 px-4">
              {date.format(post.at)}
            </div>
          )}
          <Post
            post={post}
            session={session}
            project={{ title, onOpen }}
            task={
              post.memberId
                ? tasks.get(session + ":" + post.memberId)
                : undefined
            }
          />
        </Fragment>
      ))}
    </div>
  );
}
function combine(rows: ProjectPost[], added: ProjectPost[]) {
  const ids = new Set(rows.map((p) => p.id)),
    fresh = added.filter((p) => !ids.has(p.id));
  return fresh.length ? [...rows, ...fresh].sort((a, b) => a.id - b.id) : rows;
}
export function ProjectTimeline({
  project,
  latest,
  question,
  disabled,
  onChoice,
  onOpenChat,
  visible,
  historyOpen,
  onHistoryChange,
  questionHeading,
  active,
}: {
  project: NonNullable<View["project"]>;
  latest: TimelinePage;
  question?: PendingQuestion;
  disabled: boolean;
  onChoice: (id: number, index: number | string) => Promise<void>;
  onOpenChat: () => void;
  visible: boolean;
  historyOpen: boolean;
  onHistoryChange: (open: boolean) => void;
  questionHeading: Ref<HTMLHeadingElement>;
  active: boolean;
}) {
  const session = project.id;
  const [rows, setRows] = useState(latest.posts),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [newer, setNewer] = useState(false);
  const historyButton = useRef<HTMLButtonElement>(null),
    backButton = useRef<HTMLButtonElement>(null);
  function showHistory(open: boolean) {
    onHistoryChange(open);
    requestAnimationFrame(() =>
      (open ? backButton : historyButton).current?.focus({
        preventScroll: true,
      }),
    );
  }
  const [category, setCategory] = useState("all");
  const revised = project.revision > 1;
  const directive = rows.findLast(
    (post) => post.revision === project.revision && post.kind === "directive",
  );
  const request = revised
    ? project.currentInstruction || directive?.text
    : project.brief;
  const tasks = new Map(
    project.members.map((member) => [member.id, member.task]),
  );
  const questions = new Map<number, ProjectPost>();
  const answers = new Map<number, ProjectPost>();
  for (const row of rows) {
    if (row.kind === "start" && row.memberId) tasks.set(row.memberId, row.text);
    if (row.questionId && row.kind === "question")
      questions.set(row.questionId, row);
    if (row.questionId && row.kind === "decision")
      answers.set(row.questionId, row);
  }
  const stopped = project.status === "interrupted";
  const complete = project.status === "delivered";
  const pending = question && project.status === "decision";
  const inProgress =
    project.status === "working" || project.status === "waiting";
  const update = inProgress || complete || stopped ? project.summary : "";
  const next = inProgress && project.nextStep !== update && project.nextStep;
  const viewport = useRef<HTMLDivElement>(null),
    following = useRef(true),
    lastSeen = useRef(0),
    anchor = useRef<{ id: number; y: number } | null>(null);
  useEffect(
    () => setRows((previous) => combine(previous, latest.posts)),
    [latest],
  );
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!visible || !historyOpen || !el) return;
    const last = rows.at(-1)?.id ?? 0;
    if (anchor.current) {
      const a = anchor.current,
        post = el.querySelector<HTMLElement>(`[data-post-id="${a.id}"]`);
      if (post) el.scrollTop += post.getBoundingClientRect().top - a.y;
      anchor.current = null;
    } else if (following.current) el.scrollTop = el.scrollHeight;
    if (following.current) {
      lastSeen.current = last;
      setNewer(false);
    } else if (last > lastSeen.current) setNewer(true);
  }, [rows, visible, historyOpen]);
  async function earlier(before: number) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const page = await api<TimelinePage>(
        `/api/conversations/${session}/timeline?before=${before}`,
      );
      const post = viewport.current?.querySelector<HTMLElement>(
        `[data-post-id="${before}"]`,
      );
      if (post) {
        following.current = false;
        anchor.current = { id: before, y: post.getBoundingClientRect().top };
      }
      setRows((previous) => combine(previous, page.posts));
    } catch {
      setError("以前の履歴を読み込めませんでした。もう一度お試しください。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="timeline-pane position-relative flex-column flex-fill min-w-0 min-h-0"
      hidden={!visible}
    >
      <section
        className="project-current overflow-auto flex-fill min-h-0"
        aria-label="プロジェクトの概要"
        hidden={historyOpen}
      >
        <div className="project-content mx-auto text-break">
          {pending ? (
            <div>
              <h2
                className="text-lg fw-semibold text-pretty mb-0"
                ref={questionHeading}
                tabIndex={-1}
              >
                {question.question}
              </h2>
              <ProjectAnswer
                key={question.entryId}
                session={session}
                question={question}
                progress={project.summary}
                busy={disabled}
                onAnswer={(value) => onChoice(question.entryId, value)}
              />
            </div>
          ) : (
            <div className="project-current-status">
              <h2
                className={
                  !stopped && !project.stopping && (update || next)
                    ? "visually-hidden"
                    : "text-lg fw-semibold mb-4"
                }
              >
                {project.stopping
                  ? "作業を停止しています"
                  : stopped
                    ? interruptionText(project.interruption)
                    : currentHeading[project.status]}
              </h2>
              {update && (
                <p className={stopped ? "mb-4" : "text-lg fw-semibold mb-4"}>
                  {stopped && (
                    <b className="d-block text-sm fg-2 mb-2">ここまでの結果</b>
                  )}
                  {update}
                </p>
              )}
              {(project.status === "waiting" ||
                (stopped && project.interruption === "stalled")) && (
                <button
                  className="btn-outline theme-primary btn-sm mb-2"
                  onClick={() => document.getElementById("message")?.focus()}
                >
                  指示を書く
                </button>
              )}
              {next && (
                <p className="mb-4">
                  <b className="d-block text-sm fg-2 mb-2">次の作業</b>
                  {next}
                </p>
              )}
              {complete && project.deliveryPost && (
                <ProjectDeliverable
                  key={project.deliveryPost}
                  session={session}
                  postId={project.deliveryPost}
                />
              )}
              {complete && (
                <ProjectFiles session={session} files={project.files} />
              )}
              {complete && project.resultPost && (
                <DeliveryHistory
                  session={session}
                  postId={project.resultPost}
                  requestPost={project.requestPost}
                />
              )}
              {!rows.length && !active && project.status !== "draft" && (
                <button
                  className="btn-text theme-secondary"
                  onClick={onOpenChat}
                >
                  会話を開く
                </button>
              )}
            </div>
          )}
          <div className="accordion accordion-sm accordion-flush mt-7 border-top border-muted">
            {stopped && project.detail && (
              <Disclosure label="中断の詳細">
                <p>{project.detail}</p>
              </Disclosure>
            )}
            {request && (
              <Disclosure
                label={revised ? "現在の依頼" : "最初の依頼"}
                open={
                  (stopped && project.interruption === "stalled") || undefined
                }
              >
                <p>{request}</p>
                {revised &&
                  project.brief &&
                  !request.includes(project.brief) && (
                    <>
                      <strong>最初の依頼</strong>
                      <p>{project.brief}</p>
                    </>
                  )}
              </Disclosure>
            )}
            {rows.length ? (
              <button
                type="button"
                ref={historyButton}
                className="btn-text theme-secondary btn-sm w-100 justify-content-start gap-3 py-4"
                onClick={() => showHistory(true)}
                aria-label="作業履歴を見る"
              >
                作業履歴を見る{" "}
                <span className="badge">{project.postCount}件</span>
                <Icon name="right" className="ms-auto" />
              </button>
            ) : (
              <ProjectTeamStatus project={project} showSummary={false} />
            )}
          </div>
        </div>
      </section>
      {historyOpen && (
        <header className="d-flex align-items-center flex-wrap gap-3 py-3 px-5 border-bottom border-muted">
          <h2 className="text-md fw-semibold m-0 me-auto">作業履歴</h2>
          <select
            aria-label="履歴を絞り込む"
            className="form-control form-control-sm w-auto"
            value={category}
            onChange={(e) => setCategory(e.currentTarget.value)}
          >
            <option value="all">すべて</option>
            <option value="requests">依頼</option>
            <option value="decisions">判断</option>
            <option value="results">成果</option>
          </select>
          <button
            type="button"
            className="btn-text theme-secondary btn-sm"
            ref={backButton}
            onClick={() => showHistory(false)}
          >
            <Icon name="left" />
            現在の状況に戻る
          </button>
        </header>
      )}
      <div
        className="timeline-viewport overflow-auto flex-fill min-h-0 w-100"
        hidden={!historyOpen}
        ref={viewport}
        aria-label="進捗の履歴"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current =
            el.scrollHeight - el.clientHeight - el.scrollTop < 36;
          if (following.current) {
            lastSeen.current = rows.at(-1)?.id ?? 0;
            setNewer(false);
          }
        }}
      >
        <div className="project-content mx-auto">
          {error && <p role="alert">{error}</p>}
          {historyOpen && category !== "all" && (
            <FilteredPosts
              key={category + project.postCount}
              category={category}
              session={session}
              end={project.postCount}
            />
          )}
          {category === "all" &&
            rows.map((post, i) => (
              <Fragment key={post.id}>
                {post.id > (rows[i - 1]?.id ?? 0) + 1 && (
                  <button
                    className="btn-text theme-secondary btn-sm my-3"
                    disabled={busy}
                    onClick={() => void earlier(post.id)}
                  >
                    {busy ? "読み込み中…" : "以前の履歴を読み込む"}
                  </button>
                )}
                {(!i ||
                  date.format(post.at) !== date.format(rows[i - 1]!.at)) && (
                  <div className="text-sm fw-semibold fg-2 mt-5 mb-3 px-4">
                    {date.format(post.at)}
                  </div>
                )}
                <Post
                  post={post}
                  session={session}
                  task={post.memberId ? tasks.get(post.memberId) : undefined}
                  related={
                    post.questionId
                      ? (post.kind === "decision" ? questions : answers).get(
                          post.questionId,
                        )
                      : undefined
                  }
                />
              </Fragment>
            ))}
          {historyOpen && category === "all" && (
            <ProjectTeamStatus project={project} showSummary={false} />
          )}
        </div>
      </div>
      {historyOpen && newer && (
        <button
          className="position-absolute bottom-0 end-0 m-4 btn-solid theme-primary btn-sm"
          onClick={() => {
            const el = viewport.current;
            if (el) {
              el.scrollTop = el.scrollHeight;
              following.current = true;
              lastSeen.current = rows.at(-1)?.id ?? 0;
              setNewer(false);
            }
          }}
        >
          <Icon name="down" />
          最新へ
        </button>
      )}
    </div>
  );
}
function FilteredPosts({
  session,
  category,
  requestPost,
  end,
}: {
  session: string;
  category: string;
  requestPost?: number;
  end: number;
}) {
  const [rows, setRows] = useState<ProjectPost[]>([]);
  const [cursor, setCursor] = useState(end + 1);
  const [before, setBefore] = useState<number | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setBusy(true);
    setError(false);
    const query = new URLSearchParams({ category, before: String(cursor) });
    if (requestPost) query.set("requestPost", String(requestPost));
    void api<TimelinePage>(
      "/api/conversations/" + session + "/timeline?" + query,
      "GET",
      undefined,
      abort.signal,
    )
      .then((page) => {
        if (abort.signal.aborted) return;
        setRows((previous) => combine(previous, page.posts));
        setBefore(page.before);
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => abort.abort();
  }, [session, cursor, category, requestPost, attempt]);
  const pairs = new Map(
    rows
      .filter((row) => row.questionId)
      .map((row) => [row.kind + row.questionId, row]),
  );
  return (
    <div className="filtered-records">
      {busy ? (
        <p role="status">履歴を読み込み中…</p>
      ) : error ? (
        <button
          className="btn-text theme-primary"
          onClick={() => retry((n) => n + 1)}
        >
          履歴を再読み込み
        </button>
      ) : before ? (
        <button
          className="btn-text theme-primary"
          onClick={() => setCursor(before)}
        >
          以前の履歴を読み込む
        </button>
      ) : (
        !rows.length && <p>該当する記録はありません。</p>
      )}
      {rows.map((post) => {
        const other = post.questionId
          ? pairs.get(
              (post.kind === "decision" ? "question" : "decision") +
                post.questionId,
            )
          : undefined;
        return (
          <Post key={post.id} post={post} session={session} related={other} />
        );
      })}
    </div>
  );
}

export function DeliveryHistory({
  session,
  postId,
  requestPost,
}: {
  session: string;
  postId: number;
  requestPost?: number;
}) {
  const [open, setOpen] = useState(false);
  if (!requestPost) return null;
  return (
    <div className="accordion accordion-sm mt-4">
      <Disclosure
        label={
          <>
            <Icon name="timeline" className="fg-2" />
            経緯を見る
          </>
        }
        onToggle={(e) => setOpen(e.currentTarget.open)}
      >
        {open && (
          <FilteredPosts
            key={postId}
            category="trail"
            session={session}
            requestPost={requestPost}
            end={postId}
          />
        )}
      </Disclosure>
    </div>
  );
}
