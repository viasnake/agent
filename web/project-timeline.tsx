import { ProjectTeamStatus } from "./project-team.js";
import { ProjectLink } from "./project-link.js";
import { ProjectAnswer, ProjectDeliverable } from "./project-response.js";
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
  assignment: "分担",
  start: "着手",
  progress: "進捗",
  report: "報告",
  passed: "テスト成功",
  failed: "テスト失敗",
  artifact: "成果物",
  review: "レビュー",
  revision: "差し戻し",
  question: "質問",
  decision: "回答",
  delivery: "完了報告",
  interrupted: "中断",
  resume: "再開",
};
const currentHeading = {
  delivered: "完了報告",
  interrupted: "中断の理由",
  working: "現在の作業",
  draft: "最初の依頼",
  waiting: "現在の状況",
  decision: "現在の状況",
};
const actors = {
  user: "あなた",
  lead: "進行役",
  member: "作業担当",
  reviewer: "レビュー担当",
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
function Post({
  post,
  session,
  project,
  related,
}: {
  post: ProjectPost;
  session: string;
  project?: { title: string; onOpen: (id: string) => void };
  related?: ProjectPost;
}) {
  const label =
    post.kind === "directive" && post.revision > 1
      ? "追加の指示"
      : kindLabel[post.kind];
  const author =
    post.name && post.name !== actors[post.actor]
      ? actors[post.actor] + " · " + post.name
      : actors[post.actor];
  const detailLabel =
    post.kind === "passed" || post.kind === "failed"
      ? "テストログ"
      : post.kind === "question"
        ? "提示された選択肢"
        : post.kind === "delivery"
          ? "完了の根拠"
          : "詳細";
  return (
    <article
      className={"timeline-post post-" + post.kind}
      data-post-id={post.id}
    >
      {project && (
        <ProjectLink
          className="post-project"
          id={session}
          onOpen={project.onOpen}
        >
          {project.title}
          <Icon name="right" />
        </ProjectLink>
      )}
      <details className="history-record">
        <summary>
          <time
            dateTime={new Date(post.at).toISOString()}
            title={new Date(post.at).toLocaleString("ja-JP")}
          >
            {time.format(post.at)}
          </time>
          <span className="history-preview">
            <span className="post-kind">{label}</span>
            <span className="history-text">
              {post.kind === "assignment" ? "作業を分担しました" : post.text}
            </span>
          </span>
          <Icon name="chevron" />
        </summary>
        <div className="history-detail">
          {post.kind === "assignment" && <p>{post.text}</p>}
          <dl className="history-metadata">
            <dt>記録者</dt>
            <dd>{author}</dd>
            {post.revision > 0 && (
              <>
                <dt>依頼</dt>
                <dd>第{post.revision}版</dd>
              </>
            )}
          </dl>
          {related && (
            <div className="history-related">
              <strong>{kindLabel[related.kind]}</strong>
              <p>{related.text}</p>
            </div>
          )}
          {post.detail && !post.deliverable && (
            <div className="history-evidence">
              <strong>{detailLabel}</strong>
              <pre>{post.detail}</pre>
            </div>
          )}
          {post.deliverable && (
            <ProjectDeliverable
              session={session}
              text={post.deliverable}
              detail={post.detail}
            />
          )}
          {post.file && (
            <a
              className="post-file"
              href={`/api/conversations/${session}/download?path=${encodeURIComponent(post.file)}`}
            >
              <Icon name="file" />
              パッチを保存
            </a>
          )}
        </div>
      </details>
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
    return <p className="project-empty">活動履歴はまだありません</p>;
  return (
    <div className="recent-posts">
      {posts.map(({ session, title, post }, i) => (
        <Fragment key={session + "-" + post.id}>
          {(!i ||
            date.format(post.at) !== date.format(posts[i - 1]!.post.at)) && (
            <div className="post-date">{date.format(post.at)}</div>
          )}
          <Post post={post} session={session} project={{ title, onOpen }} />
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
  const revised = project.revision > 1;
  const directive = rows.findLast(
    (post) => post.revision === project.revision && post.kind === "directive",
  );
  const request = revised
    ? directive?.text || project.currentInstruction
    : project.brief;
  const lastProgress = rows.findLast(
    (post) =>
      post.revision === project.revision &&
      (post.kind === "progress" || post.kind === "report"),
  );
  const runningTasks = project.members.filter(
    (member) => member.status === "running",
  );
  const questions = new Map<number, ProjectPost>();
  const answers = new Map<number, ProjectPost>();
  for (const row of rows) {
    if (row.questionId && row.kind === "question")
      questions.set(row.questionId, row);
    if (row.questionId && row.kind === "decision")
      answers.set(row.questionId, row);
  }
  const stopped = project.status === "interrupted";
  const complete = project.status === "delivered";
  const pending = question && project.status === "decision";
  const update = stopped
    ? project.detail ||
      rows.findLast(
        (row) =>
          row.kind === "interrupted" && row.revision === project.revision,
      )?.text ||
      project.summary
    : complete
      ? project.summary
      : lastProgress?.text || project.summary;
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
    <div className="timeline-pane" hidden={!visible}>
      <section
        className="project-current"
        aria-label="プロジェクトの概要"
        hidden={historyOpen}
      >
        <div className="project-current-inner">
          {pending ? (
            <div className="project-current-question">
              <h2 ref={questionHeading} tabIndex={-1}>
                {question.question}
              </h2>
              <ProjectAnswer
                key={question.entryId}
                session={session}
                question={question}
                busy={disabled}
                onAnswer={(value) => onChoice(question.entryId, value)}
              />
              {project.summary &&
                project.summary !== question.question &&
                project.summary !== question.context && (
                  <details className="decision-context">
                    <summary>これまでの進捗</summary>
                    <p>{project.summary}</p>
                  </details>
                )}
            </div>
          ) : (
            <div className="project-current-status">
              <h2>{currentHeading[project.status]}</h2>
              {update && <p className="project-current-update">{update}</p>}
              {!complete && !stopped && runningTasks.length > 0 && (
                <ul className="project-current-tasks">
                  {runningTasks.map((member) => (
                    <li key={member.id}>{member.task}</li>
                  ))}
                </ul>
              )}
              {!update && !runningTasks.length && (
                <p className="fg-2">
                  {project.status === "draft"
                    ? "依頼を入力すると作業が始まります。"
                    : active
                      ? "作業を開始しました。"
                      : "進捗はまだ記録されていません。"}
                </p>
              )}
              {project.nextStep && !complete && project.nextStep !== update && (
                <p className="project-next-task">
                  <b>次の作業</b>
                  {project.nextStep}
                </p>
              )}
              {complete && project.deliveryPost && (
                <ProjectDeliverable
                  key={project.deliveryPost}
                  session={session}
                  postId={project.deliveryPost}
                />
              )}
              {complete &&
                project.members
                  .filter((m) => m.file)
                  .map((m) => (
                    <a
                      key={m.id}
                      className="post-file"
                      href={`/api/conversations/${session}/download?path=${encodeURIComponent(m.file!)}`}
                    >
                      <Icon name="file" />
                      {m.file!.split("/").at(-1)} を保存
                    </a>
                  ))}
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
          <div className="current-records">
            {request && (
              <details className="current-request">
                <summary>
                  {revised
                    ? directive
                      ? "追加の指示"
                      : "現在の指示と回答"
                    : "最初の依頼"}
                  <Icon name="chevron" />
                </summary>
                <p>{request}</p>
                {revised && project.brief && (
                  <>
                    <strong>最初の依頼</strong>
                    <p>{project.brief}</p>
                  </>
                )}
              </details>
            )}
            <ProjectTeamStatus project={project} showSummary={false} />
            {rows.length > 0 && (
              <button
                type="button"
                ref={historyButton}
                className="history-link"
                onClick={() => showHistory(true)}
                aria-label="作業履歴を見る"
              >
                <Icon name="timeline" />
                作業履歴を見る <span>{project.postCount}件</span>
                <Icon name="right" />
              </button>
            )}
          </div>
        </div>
      </section>
      {historyOpen && (
        <header className="history-heading">
          <h2>作業履歴</h2>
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
        className="timeline-viewport"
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
        <div className="timeline-stream">
          {error && <p role="alert">{error}</p>}
          {rows.map((post, i) => (
            <Fragment key={post.id}>
              {post.id > (rows[i - 1]?.id ?? 0) + 1 && (
                <button
                  className="load-posts btn-text theme-secondary btn-sm"
                  disabled={busy}
                  onClick={() => void earlier(post.id)}
                >
                  {busy ? "読み込み中…" : "以前の履歴を読み込む"}
                </button>
              )}
              {(!i ||
                date.format(post.at) !== date.format(rows[i - 1]!.at)) && (
                <div className="post-date">{date.format(post.at)}</div>
              )}
              <Post
                post={post}
                session={session}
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
        </div>
      </div>
      {historyOpen && newer && (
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
