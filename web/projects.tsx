import type {
  WorkspaceDocument,
  WorkspaceOverview,
  WorkspaceThread,
} from "../src/workspace.js";
import {
  DeliveryList,
  Documents,
  Inbox,
  ReportRow,
  unread,
} from "./workspace-mail.js";
import { ListToolbar, PostTime, ThreadLink } from "./workspace-list.js";
import { workspaceViews, type WorkspaceView } from "./workspace-nav.js";
import { ProjectTeamStatus } from "./project-team.js";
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
function TopicBoard({
  limit,
  rows,
  onOpen,
}: {
  limit?: number;
  rows: ProjectRow[];
  onOpen: (id: string) => void;
}) {
  const topics = [...rows].sort(
    (a, b) =>
      (b.lastPostedAt ?? b.updatedAt) - (a.lastPostedAt ?? a.updatedAt) ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );
  return (
    <table className="topic-board" aria-label="スレッド一覧">
      <thead>
        <tr>
          <th scope="col">件名・最新投稿</th>
          <th scope="col">状態</th>
          <th scope="col">更新</th>
        </tr>
      </thead>
      <tbody>
        {topics.slice(0, limit).map((p) => {
          const excerpt =
            p.status === "decision"
              ? p.question?.question
              : p.status === "interrupted"
                ? p.detail
                : p.lastReport || p.summary;
          return (
            <tr key={p.id}>
              <th scope="row">
                <ThreadLink id={p.id} onOpen={onOpen}>
                  {p.title}
                </ThreadLink>
                {excerpt && excerpt !== p.title && <p>{excerpt}</p>}
              </th>
              <td>
                <StateLabel status={p.status} />
              </td>
              <td>
                {p.lastPostedAt || p.updatedAt ? (
                  <PostTime at={p.lastPostedAt ?? p.updatedAt} />
                ) : (
                  "—"
                )}
                <small className="topic-total">
                  {p.postCount ? (
                    <>
                      <span className="topic-count">{p.postCount}</span> 投稿
                    </>
                  ) : null}
                </small>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function ProjectCard({
  project: p,
  onOpen,
  showStatus,
}: {
  showStatus: boolean;
  project: ProjectRow;
  onOpen: (id: string) => void;
}) {
  const note =
    p.status === "interrupted"
      ? p.detail
      : p.assessment?.verdict === "revise"
        ? p.assessment.reason
        : p.summary || (p.instruction !== p.title ? p.instruction : "");
  return (
    <article className="work-card">
      <div className="card-heading">
        <h3>
          <ThreadLink className="project-link" id={p.id} onOpen={onOpen}>
            {p.title}
          </ThreadLink>
        </h3>
        <PostTime at={p.updatedAt} />
      </div>
      {showStatus && <StateLabel status={p.status} />}
      {note && <p className="portfolio-summary">{note}</p>}
      {p.status === "working" && p.nextStep && (
        <p className="work-next">
          <strong>次の作業</strong>
          {p.nextStep}
        </p>
      )}
      {(p.members.length > 0 || p.evidence || p.assessment) && (
        <ProjectTeamStatus project={p} showSummary={note !== p.summary} />
      )}
    </article>
  );
}

function HomeSection({
  title,
  count,
  action,
  onOpen,
  children,
  className,
}: {
  title: string;
  count?: React.ReactNode;
  action: string;
  onOpen: () => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={className ? "home-module " + className : "home-module"}
      aria-label={title}
    >
      <header className="module-heading">
        <h2>
          {title}
          {count !== undefined && <span className="module-count">{count}</span>}
        </h2>
        <button type="button" className="portal-link" onClick={onOpen}>
          {action}
          <Icon name="right" />
        </button>
      </header>
      {children}
    </section>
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
  const reports = current
    .filter((t) => t.notice && t.status !== "decision")
    .sort((a, b) => b.notice!.at - a.notice!.at);
  const unreadCount = current.filter(unread).length;
  const working = groups.active,
    stopped = current.filter(
      (p) => p.status === "interrupted" || p.status === "waiting",
    );
  function showBoard(next: typeof filter) {
    setFilter(next);
    setBoardQuery("");
    openMode("board");
  }
  function card(p: ProjectRow) {
    return (
      <ProjectCard
        key={p.id}
        project={p}
        onOpen={onOpen}
        showStatus={p.status === "waiting" || p.status === "interrupted"}
      />
    );
  }

  return (
    <main className="project-dashboard" aria-labelledby="projects-heading">
      <div className="project-body">
        <header className="projects-header">
          <button
            className="mobile-only btn-text theme-secondary btn-sm"
            onClick={onMenu}
            aria-label="スレッド一覧を開く"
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
              <div className="home-grid">
                {decisions.length > 0 && (
                  <HomeSection
                    title="回答待ち"
                    className="home-decisions"
                    count={decisions.length}
                    action="すべて見る"
                    onOpen={() => {
                      setMailTarget("decision");
                      openMode("inbox");
                    }}
                  >
                    {decisions.slice(0, 2).map((p) => (
                      <article className="decision-request" key={p.id}>
                        <ThreadLink
                          className="project-link"
                          id={p.id}
                          onOpen={onOpen}
                        >
                          {p.title}
                          <Icon name="right" />
                        </ThreadLink>
                        <h3>{p.question!.question}</h3>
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
                  </HomeSection>
                )}
                <HomeSection
                  title="受信箱"
                  count={unreadCount ? `未読 ${unreadCount}` : undefined}
                  action="受信箱を開く"
                  onOpen={() => {
                    setMailTarget(undefined);
                    openMode("inbox");
                  }}
                >
                  {reports.slice(0, 3).map((t) => (
                    <ReportRow
                      key={t.id}
                      thread={t}
                      onOpen={() => {
                        setMailTarget(t);
                        openMode("inbox");
                      }}
                    />
                  ))}
                  {!reports.length && (
                    <p className="portal-empty">新しい報告はありません</p>
                  )}
                </HomeSection>
                <HomeSection
                  title="進行中"
                  count={working.length}
                  action="一覧へ"
                  onOpen={() => showBoard("active")}
                >
                  {working.length ? (
                    working.slice(0, 4).map(card)
                  ) : (
                    <p className="portal-empty">進行中のスレッドはありません</p>
                  )}
                  {stopped.length > 0 && (
                    <div className="work-stopped">
                      <h3>
                        要確認 <span>{stopped.length}</span>
                      </h3>
                      {stopped.map(card)}
                    </div>
                  )}
                </HomeSection>
                <HomeSection
                  title="最近のスレッド"
                  action="掲示板を開く"
                  onOpen={() => showBoard("all")}
                >
                  {current.length ? (
                    <TopicBoard rows={current} limit={6} onOpen={onOpen} />
                  ) : (
                    <p className="portal-empty">スレッドはまだありません</p>
                  )}
                </HomeSection>
                <HomeSection
                  title="最近の納品"
                  action="成果物を開く"
                  onOpen={() => openMode("documents")}
                >
                  {documents && (
                    <DeliveryList items={documents} open={onOpen} mark={mark} />
                  )}
                  {documents?.length === 0 && (
                    <p className="portal-empty">新しい納品はありません</p>
                  )}
                </HomeSection>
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
                  <TopicBoard rows={visible} onOpen={onOpen} />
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
