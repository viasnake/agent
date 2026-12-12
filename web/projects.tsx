import { ProjectLink } from "./project-link.js";
import { SessionSearchResults } from "./search.js";
import type { MemorySource } from "./memory.js";
import {
  ProjectAnswer,
  ProjectDeliverable,
  ProjectFiles,
  interruptionText,
} from "./project-response.js";
import { RecentPosts, DeliveryHistory } from "./project-timeline.js";
import type { PortfolioPost } from "../src/project-timeline.js";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { DashboardRow as ProjectRow } from "../src/projects.js";
import { api, forget, requestId } from "./api.js";
import { Icon } from "./icons.js";

export const projectStatusLabels = {
  decision: "回答待ち",
  working: "進行中",
  delivered: "完了",
  waiting: "指示待ち",
  interrupted: "中断",
  draft: "依頼前",
};
function StateLabel({
  status,
  stopping,
}: Pick<ProjectRow, "status" | "stopping">) {
  return (
    <span className={"project-state state-" + status}>
      <i />
      {stopping ? "停止中" : projectStatusLabels[status]}
    </span>
  );
}
const updatedTime = new Intl.DateTimeFormat("ja-JP", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function projectExcerpt(p: ProjectRow) {
  if (p.status === "interrupted") return interruptionText(p.interruption);
  if (p.status === "decision") return p.question?.question;
  if (p.status === "working" || p.status === "waiting")
    return p.summary || p.nextStep;
  if (p.status === "delivered") return p.summary;
}

function normalizeSearch(text: string) {
  return text.normalize("NFKC").toLowerCase();
}

function ProjectList({
  rows,
  focusProject,
  onOpen,
}: {
  rows: ProjectRow[];
  focusProject: string | null;
  onOpen: (id: string) => void;
}) {
  const returnLink = useRef<HTMLAnchorElement>(null);
  const table = useRef<HTMLTableElement>(null);
  useLayoutEffect(() => {
    const el = table.current?.closest(".project-dashboard");
    const scroll = history.state?.listPosition;
    if (el && scroll?.id === focusProject && scroll.search === location.search)
      el.scrollTop = scroll.top;
    if (focusProject && document.activeElement === document.body)
      returnLink.current?.focus();
  }, [focusProject]);
  return (
    <table ref={table} className="project-list" aria-label="プロジェクト一覧">
      <thead>
        <tr>
          <th scope="col">プロジェクト名</th>
          <th scope="col">状態</th>
          <th scope="col">最終更新</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((p) => {
          const excerpt = projectExcerpt(p);
          return (
            <tr key={p.id}>
              <th scope="row">
                <ProjectLink
                  ref={p.id === focusProject ? returnLink : undefined}
                  id={p.id}
                  onOpen={(id) => {
                    const top =
                      table.current?.closest(".project-dashboard")?.scrollTop;
                    history.replaceState(
                      {
                        ...history.state,
                        listPosition: { id, top, search: location.search },
                      },
                      "",
                    );
                    onOpen(id);
                  }}
                >
                  {p.title}
                </ProjectLink>
                {p.pinned && (
                  <span
                    className="project-pin"
                    role="img"
                    aria-label="ピン留め済み"
                    title="ピン留め済み"
                  >
                    <Icon name="pin" />
                  </span>
                )}
                {excerpt && excerpt !== p.title && <p>{excerpt}</p>}
              </th>
              <td>
                <StateLabel status={p.status} stopping={p.stopping} />
              </td>
              <td>
                <time dateTime={new Date(p.updatedAt).toISOString()}>
                  {updatedTime.format(p.updatedAt)}
                </time>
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
  onOpen: (id: string, changeModel?: boolean) => void;
}) {
  const preview = projectExcerpt(p);
  const updated = new Date(p.completedAt ?? p.updatedAt);
  return (
    <article className="work-card">
      <div className="card-heading">
        <h3>
          <ProjectLink className="project-link" id={p.id} onOpen={onOpen}>
            {p.title}
          </ProjectLink>
        </h3>
        <time
          dateTime={updated.toISOString()}
          title={updatedTime.format(updated)}
        >
          {updated.toDateString() === new Date().toDateString()
            ? updated.toLocaleTimeString("ja-JP", {
                hour: "2-digit",
                minute: "2-digit",
              })
            : updatedTime.format(updated)}
        </time>
      </div>
      {showStatus && <StateLabel status={p.status} stopping={p.stopping} />}
      {preview && preview !== p.title && (
        <p className="portfolio-summary">{preview}</p>
      )}
      {showStatus && (
        <ProjectLink
          className="d-inline-block mt-2"
          id={p.id}
          onOpen={(id) => onOpen(id, p.interruption === "model")}
        >
          {p.interruption === "model"
            ? "モデルを変更"
            : p.status === "waiting" || p.interruption === "stalled"
              ? "依頼を確認"
              : "作業を開く"}
        </ProjectLink>
      )}
      {p.status === "delivered" && p.deliveryPost && (
        <ProjectDeliverable
          key={p.deliveryPost}
          session={p.id}
          postId={p.deliveryPost}
        />
      )}
      <ProjectFiles session={p.id} files={p.files} />
      {p.resultPost && (
        <DeliveryHistory
          session={p.id}
          postId={p.resultPost}
          requestPost={p.requestPost}
        />
      )}
    </article>
  );
}

function DecisionRequest({
  project,
  question,
  multiple,
  first,
  onOpen,
  onAnswered,
  onRefresh,
}: {
  project: ProjectRow;
  question: NonNullable<ProjectRow["question"]>;
  multiple: boolean;
  first: boolean;
  onOpen: (id: string) => void;
  onAnswered: (project: ProjectRow, origin: HTMLElement | null) => void;
  onRefresh: () => Promise<void>;
}) {
  const article = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(first);
  async function answer(value: number | string) {
    const origin = article.current;
    const entryId = question.entryId;
    const choice =
      typeof value === "string"
        ? { entryId, answer: value }
        : { entryId, option: value };
    const key = `choice-${project.id}-${entryId}`;
    try {
      await api(`/api/conversations/${project.id}/choices`, "POST", {
        requestId: await requestId(key, choice),
        choice,
      });
      forget(key);
      onAnswered(project, origin);
    } finally {
      await onRefresh();
    }
  }
  return (
    <article className="decision-request" ref={article}>
      <ProjectLink className="project-link" id={project.id} onOpen={onOpen}>
        {project.title} <Icon name="right" />
      </ProjectLink>
      {!multiple && <h3>{question.question}</h3>}
      <details
        className="decision-panel"
        open={!multiple || expanded}
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary hidden={!multiple}>
          <h3>
            {question.question}
            <Icon name="chevron" />
          </h3>
        </summary>
        <ProjectAnswer
          session={project.id}
          question={question}
          progress={project.summary}
          busy={false}
          onAnswer={answer}
        />
      </details>
    </article>
  );
}

export const dashboardTitles = {
  home: "プロジェクトの概要",
  list: "プロジェクト一覧",
  activity: "プロジェクトの活動履歴",
} as const;
type DashboardMode = keyof typeof dashboardTitles;
const projectFilters = [
  ["all", "アーカイブ以外"],
  ["decision", "回答待ち"],
  ["working", "進行中"],
  ["interrupted", "中断"],
  ["waiting", "指示待ち"],
  ["draft", "依頼前"],
  ["delivered", "完了"],
  ["archived", "アーカイブ"],
] as const;
type ProjectFilter = (typeof projectFilters)[number][0] | "active";

export function dashboardMode(search: string): DashboardMode {
  const key = new URLSearchParams(search).get("projects");
  return key === "list" || key === "board"
    ? "list"
    : key === "activity"
      ? "activity"
      : "home";
}

export function ProjectDashboard({
  search,
  focusProject,
  onNavigate,
  onOpenSource,
  onOpen,
  onNew,
  onMenu,
  sidebarOpen,
}: {
  search: string;
  focusProject: string | null;
  onNavigate: (search: string, replace?: boolean) => void;
  onOpenSource: (source: MemorySource) => Promise<void>;
  onOpen: (id: string, changeModel?: boolean) => void;
  onNew: () => void;
  onMenu: () => void;
  sidebarOpen: boolean;
}) {
  const mode = dashboardMode(search);
  const searchInput = useRef<HTMLInputElement>(null);
  const params = new URLSearchParams(search);
  const key = params.get("filter");
  const filter =
    key === "active"
      ? "active"
      : (projectFilters.find(([value]) => value === key)?.[0] ?? "all");
  const filters =
    filter === "active"
      ? [...projectFilters, ["active", "未完了すべて"] as const]
      : projectFilters;
  const query = params.get("q") ?? "";
  const [searchHistory, setSearchHistory] = useState(false);
  const [activity, setActivity] = useState<PortfolioPost[] | null>(null);
  const [rows, setRows] = useState<ProjectRow[] | null>(null),
    [error, setError] = useState("");
  const [answerReceipt, setAnswerReceipt] = useState<{
    title: string;
    focus: boolean;
  } | null>(null);
  const receiptMessage = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (answerReceipt?.focus && document.activeElement === document.body)
      receiptMessage.current?.focus();
  }, [answerReceipt]);
  useEffect(() => {
    if (mode !== "home") setAnswerReceipt(null);
  }, [mode]);
  function filterList(nextFilter: ProjectFilter, nextQuery: string) {
    const params = new URLSearchParams({ projects: "list" });
    if (nextFilter !== "all") params.set("filter", nextFilter);
    if (nextQuery) params.set("q", nextQuery);
    onNavigate("?" + params.toString(), true);
  }
  const showActivity = mode === "activity";
  const alive = useRef(false),
    generation = useRef(0);
  const syncCursor = useRef<string | undefined>(undefined);
  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      const current = () => alive.current && version === generation.current;
      if (showActivity) {
        const { posts } = await api<{ posts: PortfolioPost[] }>(
          "/api/project-dashboard/activity",
        );
        if (current()) setActivity(posts);
      } else {
        const params = new URLSearchParams({ view: "summary" });
        if (syncCursor.current) params.set("since", syncCursor.current);
        const page = await api<{
          projects: ProjectRow[];
          reset: boolean;
          removed: string[];
          cursor: string;
        }>("/api/project-dashboard?" + params);
        if (current()) {
          syncCursor.current = page.cursor;
          if (page.reset || page.removed.length || page.projects.length)
            setRows((previous) => {
              const records = new Map(
                (page.reset ? [] : (previous ?? [])).map((row) => [
                  row.id,
                  row,
                ]),
              );
              for (const id of page.removed) records.delete(id);
              for (const row of page.projects) records.set(row.id, row);
              return [...records.values()].sort(
                (a, b) => b.updatedAt - a.updatedAt,
              );
            });
        }
      }
      if (current()) setError("");
    } catch {
      if (alive.current && version === generation.current)
        setError(
          showActivity
            ? "活動履歴を読み込めませんでした。"
            : "プロジェクトを読み込めませんでした。",
        );
    }
  }, [showActivity]);
  const currentRefresh = useRef(refresh);
  useEffect(() => {
    currentRefresh.current = refresh;
    alive.current = true;
    setError("");
    let timer: ReturnType<typeof setTimeout>,
      disposed = false;
    const poll = async () => {
      if (!document.hidden) await refresh();
      if (!disposed) timer = setTimeout(() => void poll(), 3000);
    };
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    void poll();
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", visible);
    return () => {
      disposed = true;
      alive.current = false;
      generation.current++;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", visible);
    };
  }, [refresh]);
  const terms =
    mode === "list"
      ? normalizeSearch(query).trim().split(/\s+/).filter(Boolean)
      : [];
  const all = (rows ?? []).filter((p) => {
    if (!terms.length) return true;
    const text = normalizeSearch(
      [p.title, p.instruction, p.summary, p.nextStep, projectExcerpt(p)].join(
        "\n",
      ),
    );
    return terms.every((term) => text.includes(term));
  });
  const current = all.filter((p) => !p.archived),
    decisions = current.filter((p) => p.status === "decision"),
    groups = {
      all: current,
      decision: decisions,
      working: current.filter((p) => p.status === "working"),
      interrupted: current.filter((p) => p.status === "interrupted"),
      waiting: current.filter((p) => p.status === "waiting"),
      draft: current.filter((p) => p.status === "draft"),
      active: current.filter((p) => p.status !== "delivered"),
      delivered: current.filter((p) => p.status === "delivered"),
      archived: all.filter((p) => p.archived),
    };
  const visible = groups[filter];
  const stopped = current.filter(
    (p) =>
      (p.status === "interrupted" && p.interruption !== "manual") ||
      p.status === "waiting",
  );
  const recent = groups.delivered
    .toSorted(
      (a, b) =>
        (b.completedAt ?? b.lastPostedAt ?? b.updatedAt) -
        (a.completedAt ?? a.lastPostedAt ?? a.updatedAt),
    )
    .slice(0, 4);
  function recordAnswer(project: ProjectRow, origin: HTMLElement | null) {
    if (!alive.current) return;
    const focus =
      !!origin &&
      (document.activeElement === document.body ||
        origin.contains(document.activeElement));
    setAnswerReceipt({ title: project.title, focus });
    setRows(
      (previous) =>
        previous?.map((row) => {
          if (
            row.id !== project.id ||
            row.status !== "decision" ||
            row.question?.entryId !== project.question?.entryId
          )
            return row;
          return { ...row, question: undefined, status: "working" };
        }) ?? null,
    );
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
            aria-label="ナビゲーションを開く"
            aria-controls="sidebar"
            aria-expanded={sidebarOpen}
          >
            <Icon name="menu" />
          </button>
          <h1 id="projects-heading">{dashboardTitles[mode]}</h1>
          <button
            className={
              "project-create " +
              (mode === "home" && current.length
                ? "btn-outline theme-secondary"
                : "btn-solid theme-primary")
            }
            onClick={onNew}
            aria-label="新しいプロジェクトを作成"
          >
            <Icon name="plus" />
            <span className="project-create-label">新しいプロジェクト</span>
            <span className="project-create-short">作成</span>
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
        {mode === "home" && answerReceipt && (
          <p
            role="status"
            className="portfolio-receipt"
            tabIndex={-1}
            ref={receiptMessage}
          >
            <Icon name="check" />「{answerReceipt.title}」の回答を送信しました。
          </p>
        )}
        {!rows && !showActivity && !error && (
          <p role="status">プロジェクトを読み込み中…</p>
        )}
        {mode === "home" && rows && (
          <>
            {decisions.length > 0 && (
              <section
                className="work-decisions"
                aria-labelledby="decisions-heading"
              >
                <h2 id="decisions-heading">
                  <Icon name="chat" />
                  回答待ち <span>{decisions.length}</span>
                </h2>
                {decisions.map(
                  (p, index) =>
                    p.question && (
                      <DecisionRequest
                        key={p.id + "-" + p.question.entryId}
                        project={p}
                        question={p.question}
                        multiple={decisions.length > 1}
                        first={index === 0}
                        onOpen={onOpen}
                        onAnswered={recordAnswer}
                        onRefresh={async () => {
                          if (alive.current) await currentRefresh.current();
                        }}
                      />
                    ),
                )}
              </section>
            )}
            {stopped.length > 0 && (
              <section
                className="work-column work-blocked"
                aria-labelledby="work-blocked-heading"
              >
                <h2 id="work-blocked-heading">
                  対応が必要 <span>{stopped.length}</span>
                </h2>
                {stopped.map(card)}
              </section>
            )}
            {current.length === 0 && (
              <section className="work-blank">
                <Icon name="folder" />
                <h2>
                  {rows.length
                    ? "すべてのプロジェクトがアーカイブされています"
                    : "プロジェクトはまだありません"}
                </h2>
                {rows.length > 0 && (
                  <button
                    className="btn-text theme-primary"
                    onClick={() => onNavigate("?projects=list&filter=archived")}
                  >
                    アーカイブを開く
                  </button>
                )}
              </section>
            )}
            {recent.length > 0 && (
              <section
                aria-labelledby="work-results-heading"
                className="work-column"
              >
                <h2 id="work-results-heading">最近の完了</h2>
                {recent.map(card)}
                {groups.delivered.length > 4 && (
                  <button
                    className="btn-text theme-primary"
                    onClick={() =>
                      onNavigate("?projects=list&filter=delivered")
                    }
                  >
                    完了したプロジェクトをすべて見る
                  </button>
                )}
              </section>
            )}
            {!!current.length && (
              <nav
                aria-label="ほかのプロジェクト"
                className="d-flex gap-3 flex-wrap mt-3"
              >
                {groups.working.length > 0 && (
                  <button
                    className="btn-text theme-primary"
                    onClick={() => onNavigate("?projects=list&filter=working")}
                  >
                    進行中の{groups.working.length}件を見る
                  </button>
                )}
                <button
                  className="btn-text theme-secondary"
                  onClick={() => onNavigate("?projects=list")}
                >
                  一覧を開く
                </button>
              </nav>
            )}
          </>
        )}
        {mode === "activity" && (
          <section aria-label="最近の活動">
            {activity ? (
              <RecentPosts posts={activity} onOpen={onOpen} />
            ) : (
              !error && <p role="status">活動履歴を読み込み中…</p>
            )}
          </section>
        )}
        {mode === "list" && rows && (
          <section aria-label="プロジェクトの検索と一覧">
            <div className="d-flex justify-content-end mb-2">
              <a
                className="small"
                href="?projects=activity"
                onClick={(event) => {
                  if (
                    event.button === 0 &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.shiftKey &&
                    !event.altKey
                  ) {
                    event.preventDefault();
                    onNavigate("?projects=activity");
                  }
                }}
              >
                活動履歴
              </a>
            </div>
            <div className="project-list-toolbar">
              <div
                className="project-list-search"
                role="search"
                aria-label="プロジェクトの検索"
              >
                <Icon name="search" />
                <input
                  type="search"
                  className="form-control"
                  aria-label="プロジェクトを検索"
                  ref={searchInput}
                  title="プロジェクト名・依頼の冒頭・進捗から検索"
                  placeholder="名前・依頼・進捗で検索"
                  value={query}
                  onChange={(event) => filterList(filter, event.target.value)}
                />
              </div>
              <select
                className="form-control project-filter-select"
                aria-label="表示対象"
                value={filter}
                onChange={(event) =>
                  filterList(event.target.value as ProjectFilter, query)
                }
              >
                {filters.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label} ({groups[value].length})
                  </option>
                ))}
              </select>
              <div
                className="portfolio-filter"
                role="group"
                aria-label="表示対象"
              >
                {filters.map(([value, label]) => (
                  <button
                    key={value}
                    aria-pressed={filter === value}
                    onClick={() => filterList(value, query)}
                  >
                    {label} <span>{groups[value].length}</span>
                  </button>
                ))}
              </div>
            </div>
            {visible.length ? (
              <ProjectList
                rows={visible.toSorted(
                  (a, b) => Number(b.pinned) - Number(a.pinned),
                )}
                focusProject={focusProject}
                onOpen={onOpen}
              />
            ) : (
              <div className="work-empty" role="status">
                {terms.length ? (
                  <>
                    検索条件に一致するプロジェクトはありません。{" "}
                    <button
                      className="btn-text theme-primary btn-sm"
                      onClick={() => {
                        filterList(filter, "");
                        searchInput.current?.focus();
                      }}
                    >
                      検索をクリア
                    </button>
                  </>
                ) : (
                  "該当するプロジェクトはありません。"
                )}
              </div>
            )}
            {query.trim().length > 200 ? (
              <p className="work-empty">
                会話本文を検索するには、検索語を200文字以内にしてください。
              </p>
            ) : (
              query.trim() && (
                <details
                  className="project-history-search"
                  open={searchHistory}
                  onToggle={(event) =>
                    setSearchHistory(event.currentTarget.open)
                  }
                >
                  <summary>すべてのプロジェクトの会話本文を検索</summary>
                  {searchHistory && (
                    <SessionSearchResults
                      query={query}
                      scope="project"
                      onSelect={onOpenSource}
                    />
                  )}
                </details>
              )
            )}
          </section>
        )}
      </div>
    </main>
  );
}
