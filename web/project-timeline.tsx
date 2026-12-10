import { ProjectTeamStatus } from "./project-team.js";
import { ProjectLink } from "./project-link.js";
import {
  CompletionDetails,
  ProjectAnswer,
  ProjectDeliverable,
  ProjectPatches,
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
  waiting: "作業は完了していません",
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
  const label =
    post.kind === "directive" && post.revision > 1
      ? "追加の指示"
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
  const preview = publicText ? post.text : undefined;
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
            {preview && <span className="post-kind">{label}</span>}
            <span className="history-text">{preview || label}</span>
          </span>
          <Icon name="chevron" />
        </summary>
        <div className="history-detail">
          {!publicText && task && (
            <div className="history-related">
              <strong>対象の作業</strong>
              <p>{task}</p>
            </div>
          )}
          {!publicText && (
            <div className="history-original">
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
            <div className="history-metadata">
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
          {related && (
            <div className="history-related">
              <strong>{kindLabel[related.kind]}</strong>
              <p>{related.text}</p>
            </div>
          )}
          {post.kind === "delivery" && !post.deliverable && (
            <CompletionDetails detail={post.detail} review={post.review} />
          )}
          {post.detail && post.kind !== "delivery" && (
            <div className="history-evidence">
              <strong>{detailLabel}</strong>
              {post.kind === "passed" || post.kind === "failed" ? (
                <pre>{post.detail}</pre>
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
              detail={post.detail}
              review={post.review}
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
    return <p className="project-empty">活動履歴はまだありません。</p>;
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
            <div className="post-date">{date.format(post.at)}</div>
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
  const revised = project.revision > 1;
  const directive = rows.findLast(
    (post) => post.revision === project.revision && post.kind === "directive",
  );
  const request = revised
    ? directive?.text || project.currentInstruction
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
  const update = inProgress || complete ? project.summary : "";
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
            </div>
          ) : (
            <div className="project-current-status">
              <h2 className={update || next ? "visually-hidden" : undefined}>
                {currentHeading[project.status]}
              </h2>
              {update && <p className="project-current-update">{update}</p>}
              {next && (
                <p className="project-next-task">
                  <b>次の作業</b>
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
              <ProjectPatches project={project} />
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
            {stopped && project.detail && (
              <details className="current-request">
                <summary>
                  中断の詳細
                  <Icon name="chevron" />
                </summary>
                <p>{project.detail}</p>
              </details>
            )}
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
            {rows.length ? (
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
            ) : (
              <ProjectTeamStatus project={project} showSummary={false} />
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
          {historyOpen && (
            <ProjectTeamStatus project={project} showSummary={false} />
          )}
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
