import type {
  WorkspaceDocument,
  WorkspaceOverview,
  WorkspaceThread,
} from "../src/workspace.js";
import { DeliveryList, Documents, Inbox } from "./workspace-mail.js";
import "./workspace-home.css";
import { ListToolbar, PostTime, ThreadLink } from "./workspace-list.js";
import { workspaceViews, type WorkspaceView } from "./workspace-nav.js";
import { ProjectAnswer } from "./project-response.js";
import { RecentPosts } from "./project-timeline.js";
import type { PortfolioPost } from "../src/project-timeline.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectRow } from "../src/projects.js";
import { api, forget, requestId } from "./api.js";
import { Icon } from "./icons.js";

export const projectStatusLabels = {
  decision: "回答待ち",
  working: "進行中",
  delivered: "完了",
  waiting: "未完了",
  interrupted: "中断",
  draft: "未投稿",
  history: "履歴あり",
  answered: "返信済み",
};
function StateLabel({ status }: { status: ProjectRow["status"] }) {
  return (
    <span className={"project-state state-" + status}>
      <i />
      {projectStatusLabels[status]}
    </span>
  );
}
function byLastPost(a: ProjectRow, b: ProjectRow) {
  return (
    (b.lastPostedAt ?? b.updatedAt) - (a.lastPostedAt ?? a.updatedAt) ||
    b.updatedAt - a.updatedAt ||
    a.id.localeCompare(b.id)
  );
}
function homeThreads(rows: WorkspaceThread[]) {
  const open: WorkspaceThread[] = [];
  const recent: WorkspaceThread[] = [];
  for (const thread of [...rows].sort(byLastPost)) {
    if (
      ["decision", "working", "waiting", "interrupted"].includes(thread.status)
    )
      open.push(thread);
    else recent.push(thread);
  }
  return open.concat(recent.slice(0, Math.max(0, 8 - open.length)));
}

function ThreadTable({
  view,
  rows,
  open,
  read,
}: {
  view: "home" | "board";
  rows: WorkspaceThread[];
  open: (id: string) => void;
  read: (thread: WorkspaceThread) => void;
}) {
  const board = view === "board";
  return (
    <table
      className="work-index"
      aria-label={board ? "スレッド一覧" : "作業一覧"}
    >
      <thead>
        <tr>
          <th scope="col">依頼</th>
          <th scope="col">状態</th>
          <th scope="col">最新の状況</th>
          <th scope="col">更新</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((thread) => {
          const { notice, summary } = thread;
          let progress =
            notice?.kind === "question" ? summary : notice?.text || summary;
          if (board)
            progress =
              (thread.status === "decision" && thread.question?.question) ||
              thread.lastReport ||
              summary;
          if (thread.status === "interrupted" && thread.detail)
            progress = thread.detail;
          if (board && progress === thread.title) progress = "";
          const at = thread.lastPostedAt ?? thread.updatedAt;
          return (
            <tr key={thread.id}>
              <th scope="row" className="work-subject">
                <ThreadLink id={thread.id} onOpen={open}>
                  {thread.title}
                </ThreadLink>
              </th>
              <td className="work-status">
                <StateLabel status={thread.status} />
              </td>
              <td className="work-progress">
                {!thread.archived && notice && progress === notice.text ? (
                  <button
                    type="button"
                    className="work-report"
                    onClick={() => read(thread)}
                    title="報告を読む"
                  >
                    {progress}
                  </button>
                ) : progress ? (
                  <span>{progress}</span>
                ) : (
                  <span className="work-no-report">—</span>
                )}
                {thread.status === "working" && thread.nextStep && (
                  <small>
                    <b>次の作業</b>
                    {thread.nextStep}
                  </small>
                )}
              </td>
              <td className="work-time">
                {at ? <PostTime at={at} /> : "—"}
                {board && thread.postCount > 0 && (
                  <small className="thread-posts">
                    <span className="topic-count">{thread.postCount}</span> 投稿
                  </small>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function ProjectDashboard({
  mode,
  openMode,
  onOpen,
  onNew,
  onMenu,
}: {
  onOpen: (id: string) => void;
  onNew: () => void;
  onMenu: () => void;
  mode: WorkspaceView;
  openMode: (view: WorkspaceView) => void;
}) {
  const [activity, setActivity] = useState<PortfolioPost[] | null>(null);
  const [rows, setRows] = useState<WorkspaceThread[] | null>(null),
    [error, setError] = useState(""),
    [answerError, setAnswerError] = useState(""),
    [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState<
    "all" | "decision" | "active" | "delivered" | "archived"
  >("all");
  const [documents, setDocuments] = useState<WorkspaceDocument[] | null>(null);
  const [boardQuery, setBoardQuery] = useState("");
  const [mailTarget, setMailTarget] = useState<WorkspaceThread | "decision">();
  useEffect(() => {
    if (mode !== "inbox") setMailTarget(undefined);
  }, [mode]);
  const documentScope =
    mode === "documents" ? "1" : mode === "home" ? "recent" : undefined;
  const showActivity = mode === "activity";
  const alive = useRef(false),
    generation = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      const result = await api<WorkspaceOverview>(
        "/api/workspace" + (documentScope ? "?documents=" + documentScope : ""),
      );
      const feed = showActivity
        ? await api<{ posts: PortfolioPost[] }>(
            "/api/project-dashboard/activity",
          )
        : undefined;
      if (alive.current && version === generation.current) {
        if (feed) setActivity(feed.posts);
        setRows(result.threads);
        setDocuments(result.documents);
        setError("");
      }
    } catch (e) {
      if (alive.current && version === generation.current)
        setError(e instanceof Error ? e.message : "進捗を取得できませんでした");
    }
  }, [showActivity, documentScope]);
  useEffect(() => {
    alive.current = true;
    setDocuments(null);
    let timer: ReturnType<typeof setTimeout>,
      disposed = false;
    const poll = async () => {
      if (!document.hidden) await refresh();
      if (!disposed) timer = setTimeout(() => void poll(), 3500);
    };
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    void poll();
    document.addEventListener("visibilitychange", visible);
    return () => {
      disposed = true;
      alive.current = false;
      generation.current++;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);
  async function decide(p: ProjectRow, option: number | string) {
    if (!p.question || busy) return;
    const entryId = p.question.entryId,
      choice =
        typeof option === "string"
          ? { entryId, answer: option }
          : { entryId, option },
      key = `choice-${p.id}-${choice.entryId}`;
    setBusy(p.id);
    setAnswerError("");
    try {
      await api(`/api/conversations/${p.id}/choices`, "POST", {
        requestId: await requestId(key, choice),
        choice,
      });
      forget(key);
    } catch (e) {
      setAnswerError(e instanceof Error ? e.message : "回答を送れませんでした");
    } finally {
      await refresh();
      setBusy(null);
    }
  }
  async function mark(session: string, id: number) {
    if ((rows?.find((t) => t.id === session)?.readThrough ?? 0) >= id) return;
    try {
      const result = await api<{ readThrough: number }>(
        `/api/conversations/${session}/read-through`,
        "POST",
        { postId: id },
      );
      if (alive.current) {
        generation.current++;
        setRows(
          (current) =>
            current?.map((t) =>
              t.id === session
                ? {
                    ...t,
                    readThrough: Math.max(t.readThrough, result.readThrough),
                  }
                : t,
            ) ?? null,
        );
      }
    } catch (e) {
      if (alive.current)
        setAnswerError(
          e instanceof Error ? e.message : "既読を保存できませんでした",
        );
    }
  }
  const all = rows ?? [],
    current = all.filter((p) => !p.archived),
    decisions = current.filter((p) => p.status === "decision"),
    groups = {
      all: current,
      decision: decisions,
      active: current.filter((p) => p.status === "working"),
      delivered: current.filter((p) => p.status === "delivered"),
      archived: all.filter((p) => p.archived),
    };
  const boardText = boardQuery.trim().toLocaleLowerCase();
  const visible = groups[filter].filter((t) =>
    [
      t.title,
      t.summary,
      t.lastReport,
      t.question?.question,
      ...t.members.map((m) => m.role),
    ].some((v) => v?.toLocaleLowerCase().includes(boardText)),
  );
  const work = mode === "home" ? homeThreads(current) : [];
  function readReport(thread: WorkspaceThread) {
    setMailTarget(thread);
    openMode("inbox");
  }

  return (
    <main className="project-dashboard" aria-labelledby="projects-heading">
      <div className="project-body">
        <header className="projects-header">
          <button
            className="mobile-only btn-text theme-secondary btn-sm"
            onClick={onMenu}
            aria-label="スレッド一覧を開く"
            aria-controls="sidebar"
          >
            <Icon name="menu" />
          </button>
          <h1 id="projects-heading">{workspaceViews[mode].label}</h1>
          <button
            className="mobile-compose btn-solid theme-primary"
            onClick={onNew}
          >
            <Icon name="plus" /> 依頼を書く
          </button>
        </header>
        {error && (
          <p role="alert">
            {error}{" "}
            <button
              className="btn-text theme-primary"
              onClick={() => void refresh()}
            >
              再読み込み
            </button>
          </p>
        )}
        {answerError && <p role="alert">{answerError}</p>}
        {!rows && !error && <p role="status">進捗を読み込み中…</p>}
        {rows && (
          <>
            {mode === "home" && (
              <div className="home-content">
                {decisions.length > 0 && (
                  <section className="home-attention" aria-label="回答待ち">
                    <header className="home-heading">
                      <h2>
                        回答待ち <span>{decisions.length}</span>
                      </h2>
                      <button
                        type="button"
                        className="portal-link"
                        onClick={() => {
                          setMailTarget("decision");
                          openMode("inbox");
                        }}
                      >
                        受信箱で確認 <Icon name="right" />
                      </button>
                    </header>
                    {decisions.slice(0, 2).map((p) => (
                      <article className="home-question" key={p.id}>
                        <div className="question-subject">
                          <ThreadLink id={p.id} onOpen={onOpen}>
                            {p.title} <Icon name="right" />
                          </ThreadLink>
                          <h3>{p.question!.question}</h3>
                        </div>
                        <ProjectAnswer
                          key={p.question!.entryId}
                          question={p.question!}
                          busy={!!busy}
                          onAnswer={(value) => void decide(p, value)}
                        />
                        {p.summary ||
                        (p.assessment &&
                          "sources" in p.assessment &&
                          p.assessment.sources?.length) ? (
                          <details className="decision-context">
                            <summary>背景</summary>
                            {p.summary && <p>{p.summary}</p>}
                            {p.assessment &&
                              "sources" in p.assessment &&
                              p.assessment.sources?.map(({ label, quote }) => (
                                <blockquote className="work-source" key={quote}>
                                  <strong>{label}</strong>
                                  {quote}
                                </blockquote>
                              ))}
                          </details>
                        ) : null}
                      </article>
                    ))}
                  </section>
                )}
                <section className="home-work" aria-label="作業の進捗">
                  <header className="home-heading">
                    <h2>
                      作業一覧 <span>{current.length}</span>
                    </h2>
                    {current.length > work.length && (
                      <button
                        type="button"
                        className="portal-link"
                        onClick={() => {
                          setFilter("all");
                          setBoardQuery("");
                          openMode("board");
                        }}
                      >
                        掲示板で全件表示 <Icon name="right" />
                      </button>
                    )}
                  </header>
                  {work.length ? (
                    <ThreadTable
                      view="home"
                      rows={work}
                      open={onOpen}
                      read={readReport}
                    />
                  ) : (
                    <p className="portal-empty">依頼はまだありません</p>
                  )}
                </section>
                {!!documents?.length && (
                  <details className="home-deliveries">
                    <summary>
                      <Icon name="library" />
                      最近の成果物
                      <Icon name="chevron" />
                    </summary>
                    <DeliveryList items={documents} open={onOpen} mark={mark} />
                    <button
                      type="button"
                      className="portal-more"
                      onClick={() => openMode("documents")}
                    >
                      成果物一覧へ <Icon name="right" />
                    </button>
                  </details>
                )}
              </div>
            )}
            {mode === "inbox" && (
              <Inbox
                initial={mailTarget === "decision" ? undefined : mailTarget}
                decisionsOnly={mailTarget === "decision"}
                threads={all}
                open={onOpen}
                busy={!!busy}
                mark={mark}
                answer={decide}
              />
            )}
            {mode === "documents" && !documents && !error && (
              <p role="status">成果物を読み込み中…</p>
            )}
            {mode === "documents" && documents && (
              <Documents items={documents} open={onOpen} mark={mark} />
            )}
            {mode === "activity" && (
              <section className="workspace-list" aria-label="最近の報告">
                {activity ? (
                  <RecentPosts posts={activity} onOpen={onOpen} />
                ) : (
                  !error && <p role="status">報告を読み込み中…</p>
                )}
              </section>
            )}
            {mode === "board" && (
              <section className="workspace-list" aria-label="掲示板">
                <ListToolbar
                  label="表示するスレッド"
                  value={filter}
                  onSelect={setFilter}
                  options={[
                    { value: "all", label: "すべて", count: groups.all.length },
                    {
                      value: "decision",
                      label: "回答待ち",
                      count: groups.decision.length,
                    },
                    {
                      value: "active",
                      label: "進行中",
                      count: groups.active.length,
                    },
                    {
                      value: "delivered",
                      label: "完了",
                      count: groups.delivered.length,
                    },
                    {
                      value: "archived",
                      label: "アーカイブ",
                      count: groups.archived.length,
                    },
                  ]}
                  search="掲示板を検索"
                  placeholder="件名・報告・担当で検索"
                  query={boardQuery}
                  onSearch={setBoardQuery}
                />
                {visible.length ? (
                  <ThreadTable
                    view="board"
                    rows={visible.sort(byLastPost)}
                    open={onOpen}
                    read={readReport}
                  />
                ) : (
                  <p className="portal-empty">該当するスレッドはありません。</p>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </main>
  );
}
