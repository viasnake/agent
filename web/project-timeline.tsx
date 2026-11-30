import "./thread-view.css";
import { ProjectTeamStatus, projectRoles } from "./project-team.js";
import { ProjectAnswer, ProjectDeliverable } from "./project-response.js";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  PortfolioPost,
  ProjectPost,
  TimelinePage,
} from "../src/project-timeline.js";
import type { PendingQuestion } from "../src/choices.js";
import { api, type View } from "./api.js";
import { ThreadLink } from "./workspace-list.js";
import { Icon } from "./icons.js";

export const kindLabel = {
  reply: "返信",
  directive: "指示",
  assignment: "分担",
  start: "着手",
  progress: "進捗",
  report: "報告",
  passed: "テスト成功",
  failed: "テスト失敗",
  artifact: "成果物",
  review: "検証開始",
  review_error: "検証中断",
  revision: "差し戻し",
  question: "質問",
  decision: "回答",
  delivery: "納品",
  interrupted: "中断",
  resume: "再開",
};
export const actors = {
  user: "あなた",
  lead: projectRoles.lead,
  member: "担当",
  reviewer: projectRoles.reviewer,
  system: "システム",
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
export function Post({
  post,
  session,
  project,
  currentAction,
  children,
}: {
  post: ProjectPost;
  session: string;
  project?: ReactNode;
  currentAction?: ReactNode;
  children?: ReactNode;
}) {
  const name = post.name || actors[post.actor];
  const timestamp = (
    <time
      dateTime={new Date(post.at).toISOString()}
      title={`${new Date(post.at).toLocaleString("ja-JP")} · 投稿 #${post.id}`}
    >
      {time.format(post.at)}
    </time>
  );
  if ((post.kind === "start" || post.kind === "review") && !project) {
    return (
      <article
        className={"timeline-post post-notice post-" + post.kind}
        data-post-id={post.id}
      >
        <details className="start-notice">
          <summary>
            <span className="post-kind">{kindLabel[post.kind]}</span>
            <span>{name}</span>
            {post.model && <small className="post-model">{post.model}</small>}
            {timestamp}
            <Icon name="chevron" />
          </summary>
          <p>{post.text}</p>
        </details>
      </article>
    );
  }
  return (
    <article
      className={
        "timeline-post post-" + post.kind + (children ? " awaiting-answer" : "")
      }
      data-post-id={post.id}
    >
      <div className="post-main">
        {project}
        <header>
          <span className="post-kind">{kindLabel[post.kind]}</span>
          <strong>{name}</strong>
          {post.model && <span className="post-model">{post.model}</span>}
          {timestamp}
        </header>
        {currentAction ?? <p>{post.text}</p>}
        {post.deliverable && !currentAction && (
          <ProjectDeliverable
            session={session}
            text={post.deliverable}
            detail={post.detail}
          />
        )}
        {post.detail &&
          !post.deliverable &&
          !(post.kind === "question" && (children || currentAction)) && (
            <details className="post-details">
              <summary>
                {post.kind === "delivery"
                  ? "完了の根拠"
                  : post.kind === "passed" || post.kind === "failed"
                    ? "テストログ"
                    : post.kind === "question"
                      ? "選択肢"
                      : "詳細"}
              </summary>
              <pre>{post.detail}</pre>
            </details>
          )}
        {post.file && <PostFile session={session} file={post.file} />}
        {children}
      </div>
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
    return <p className="project-empty">報告はまだありません</p>;
  return (
    <div className="recent-posts">
      {posts.map(({ session, title, post }, i) => (
        <Fragment key={session + "-" + post.id}>
          {(!i ||
            date.format(post.at) !== date.format(posts[i - 1]!.post.at)) && (
            <div className="post-date">{date.format(post.at)}</div>
          )}
          <Post
            post={post}
            session={session}
            project={
              <ThreadLink className="post-project" id={session} onOpen={onOpen}>
                {title}
                <Icon name="right" />
              </ThreadLink>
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
  onHistory,
  visible,
  active,
}: {
  project: NonNullable<View["project"]>;
  latest: TimelinePage;
  question?: PendingQuestion;
  disabled: boolean;
  onChoice: (id: number, index: number | string) => Promise<void>;
  onHistory: () => void;
  visible: boolean;
  active: boolean;
}) {
  const session = project.id;
  const revised =
    !!project.currentInstruction &&
    project.currentInstruction !== project.brief;
  const request = project.currentInstruction || project.brief;
  const [rows, setRows] = useState(latest.posts),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [newer, setNewer] = useState(false);
  const briefing = useRef<HTMLDivElement>(null),
    viewport = useRef<HTMLDivElement>(null),
    following = useRef(true),
    lastSeen = useRef(0),
    anchor = useRef<{ id: number; y: number } | null>(null);
  useEffect(
    () => setRows((previous) => combine(previous, latest.posts)),
    [latest],
  );
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!visible || !el) return;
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
  }, [rows, visible, question?.entryId]);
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
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "以前の投稿を取得できませんでした",
      );
    } finally {
      setBusy(false);
    }
  }
  const delivered = project.status === "delivered";
  const delivery = project.deliveryPost
    ? rows.find(
        (post) => post.id === project.deliveryPost && post.kind === "delivery",
      )
    : undefined;
  const summary =
    project.status === "interrupted"
      ? project.detail || project.summary
      : project.summary;
  function openBriefing() {
    const panel = briefing.current;
    if (!panel) return;
    const preview = panel.querySelector<HTMLDetailsElement>(
      ".project-deliverable",
    );
    if (preview) preview.open = true;
    const control = panel.querySelector<HTMLElement>(
      "button:not(:disabled), summary",
    );
    (control ?? panel).focus();
  }
  function currentAction(post: ProjectPost) {
    let label: string;
    if (
      post.kind === "question" &&
      question &&
      post.questionId === question.entryId
    ) {
      label = "質問に回答";
    } else if (
      post.kind === "delivery" &&
      delivered &&
      post.revision === project.revision &&
      (post.id === project.deliveryPost ||
        (!post.deliverable && post.text === summary))
    ) {
      label = project.deliveryPost ? "成果物を開く" : "完了報告を見る";
    } else {
      return;
    }
    return (
      <button className="thread-log-link" onClick={openBriefing}>
        {label}
      </button>
    );
  }
  return (
    <div className="timeline-pane" hidden={!visible}>
      <section className="topic-intro" aria-label="スレッドの概要">
        <div className="topic-intro-inner">
          {(question ||
            summary ||
            project.nextStep ||
            project.deliveryPost) && (
            <div
              className={"thread-brief" + (question ? " thread-question" : "")}
              ref={briefing}
              tabIndex={-1}
            >
              {question ? (
                <>
                  <h2>{question.question}</h2>
                  <ProjectAnswer
                    key={question.entryId}
                    question={question}
                    busy={disabled}
                    onAnswer={(value) => void onChoice(question.entryId, value)}
                  />
                </>
              ) : (
                <>
                  <h2>{delivered ? "完了報告" : "進捗"}</h2>
                  {summary && <p>{summary}</p>}
                  {project.nextStep && (
                    <p className="thread-next">
                      <strong>次の作業</strong>
                      {project.nextStep}
                    </p>
                  )}
                  {delivered && project.deliveryPost && (
                    <ProjectDeliverable
                      key={project.deliveryPost}
                      session={session}
                      postId={project.deliveryPost}
                      text={delivery?.deliverable}
                      detail={delivery?.detail}
                    />
                  )}
                </>
              )}
            </div>
          )}
          <div className="thread-record-details">
            {request && (
              <details className="topic-request">
                <summary>
                  依頼内容
                  <Icon name="chevron" />
                </summary>
                {revised && <b>現在の依頼</b>}
                <p>{request}</p>
                {revised && project.brief && (
                  <>
                    <b>最初の依頼</b>
                    <p>{project.brief}</p>
                  </>
                )}
              </details>
            )}
            <ProjectTeamStatus project={project} />
          </div>
        </div>
      </section>
      <div
        className="timeline-viewport"
        ref={viewport}
        aria-label="スレッドの投稿"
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
        <div className="timeline-stream">
          {!rows.length && (
            <div className="timeline-empty">
              <p>投稿はまだありません</p>
              <button className="btn-text theme-secondary" onClick={onHistory}>
                実行履歴を開く
              </button>
            </div>
          )}
          {error && <p role="alert">{error}</p>}
          {rows.map((post, i) => (
            <Fragment key={post.id}>
              {post.id > (rows[i - 1]?.id ?? 0) + 1 && (
                <button
                  className="load-posts btn-text theme-secondary btn-sm"
                  disabled={busy}
                  onClick={() => void earlier(post.id)}
                >
                  {busy ? "読み込み中…" : "以前の投稿"}
                </button>
              )}
              {(!i ||
                date.format(post.at) !== date.format(rows[i - 1]!.at)) && (
                <div className="post-date">{date.format(post.at)}</div>
              )}
              <Post
                post={post}
                session={session}
                currentAction={currentAction(post)}
              />
            </Fragment>
          ))}
          {active && (
            <div className="timeline-live" role="status">
              <span className="running-dot" />
              チームが作業中
            </div>
          )}
        </div>
      </div>
      {newer && (
        <button
          className="timeline-new btn-solid theme-primary btn-sm"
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
