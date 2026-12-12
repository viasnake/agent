import { ProjectLink, followLink } from "./project-link.js";
import { SessionSearchResults } from "./search.js";
import type { MemorySource } from "./memory.js";
import {
  Disclosure,
  ProjectAnswer,
  ProjectDeliverable,
  ProjectFiles,
  interruptionText,
} from "./project-response.js";
import { RecentPosts, DeliveryHistory } from "./project-timeline.js";
import type { PortfolioPost } from "../src/project-timeline.js";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { DashboardRow as ProjectRow } from "../src/projects.js";
import { api, forget, requestId } from "./api.js";
import { Icon } from "./icons.js";

const projectStates = {
  decision: ["回答待ち", "primary"],
  working: ["進行中", "primary"],
  delivered: ["完了", "success"],
  waiting: ["指示待ち", "warning"],
  interrupted: ["中断", "warning"],
  draft: ["依頼前", "secondary"],
  stopping: ["停止中", "secondary"],
} as const;
export function ProjectStatus({
  project,
  id,
}: {
  project: Pick<ProjectRow, "status" | "stopping">;
  id?: string;
}) {
  const [label, theme] =
    projectStates[project.stopping ? "stopping" : project.status];
  return (
    <span
      id={id}
      className={`badge badge-subtle theme-${theme} fg-emphasis-${theme}`}
    >
      {label}
    </span>
  );
}
function ProjectSection({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <h2 className="text-md fw-semibold d-flex align-items-center gap-3 mb-4">
        {title}
        {count !== undefined && <span className="badge">{count}</span>}
      </h2>
      <div className="list-group">{children}</div>
    </section>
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
    <table
      ref={table}
      className="project-list table table-hover align-middle mb-0"
      aria-label="プロジェクト一覧"
    >
      <thead className="text-xs fg-2 text-nowrap">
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
            <tr key={p.id} className="position-relative">
              <th scope="row" className="fw-normal">
                <ProjectLink
                  className="stretched-link fw-semibold text-md fg-body text-decoration-none text-break"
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
                    className="ms-2 fg-2"
                    role="img"
                    aria-label="ピン留め済み"
                    title="ピン留め済み"
                  >
                    <Icon name="pin" />
                  </span>
                )}
                {excerpt && excerpt !== p.title && (
                  <p className="mb-0 mt-2 fg-2 text-break">{excerpt}</p>
                )}
              </th>
              <td>
                <ProjectStatus project={p} />
              </td>
              <td>
                <time
                  className="fg-2 text-sm text-nowrap"
                  dateTime={new Date(p.updatedAt).toISOString()}
                >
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
}: {
  project: ProjectRow;
  onOpen: (id: string, changeModel?: boolean) => void;
}) {
  const blocked = p.status === "waiting" || p.status === "interrupted";
  const preview = projectExcerpt(p);
  const updated = new Date(p.completedAt ?? p.updatedAt);
  return (
    <article className="list-group-item p-5 text-break">
      <div className="d-flex align-items-baseline gap-3">
        <h3 className="text-md fw-semibold mb-0 me-auto">
          <ProjectLink
            className="fg-body text-decoration-none"
            id={p.id}
            onOpen={onOpen}
          >
            {p.title}
          </ProjectLink>
        </h3>
        <time
          className="fg-2 text-xs text-nowrap"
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
      {preview && preview !== p.title && (
        <p className="mt-2 mb-0 fg-2 lh-lg">{preview}</p>
      )}
      {blocked && (
        <ProjectLink
          className="btn-outline theme-secondary btn-sm mt-4"
          id={p.id}
          onOpen={(id) => onOpen(id, p.interruption === "model")}
        >
          <Icon name={p.interruption === "model" ? "agent" : "right"} />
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
  const form = (
    <ProjectAnswer
      session={project.id}
      question={question}
      progress={project.summary}
      busy={false}
      onAnswer={answer}
    />
  );
  const heading = (
    <h3 className="text-lg fw-semibold text-pretty my-0">
      {question.question}
    </h3>
  );
  return (
    <article
      className="list-group-item p-5 text-break accordion accordion-sm accordion-flush"
      ref={article}
    >
      <ProjectLink
        className="d-inline-flex align-items-center gap-1 fg-2 text-decoration-none mb-3"
        id={project.id}
        onOpen={onOpen}
      >
        {project.title} <Icon name="right" />
      </ProjectLink>
      {multiple ? (
        <details
          className="accordion-item border-0"
          open={expanded}
          onToggle={(event) => setExpanded(event.currentTarget.open)}
        >
          <summary className="accordion-header gap-3 bg-transparent shadow-none p-0">
            {heading}
            <Icon name="chevron" className="accordion-icon" />
          </summary>
          {form}
        </details>
      ) : (
        <>
          {heading}
          {form}
        </>
      )}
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
type ProjectFilter = (typeof projectFilters)[number][0];

export function dashboardMode(search: string): DashboardMode {
  const key = new URLSearchParams(search).get("projects");
  return key === "list" ? "list" : key === "activity" ? "activity" : "home";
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
  const filter = projectFilters.find(([value]) => value === key)?.[0] ?? "all";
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
        const cursor = syncCursor.current;
        const page = await api<{
          projects: ProjectRow[];
          reset: boolean;
          removed: string[];
          cursor: string;
        }>(
          "/api/project-dashboard" +
            (cursor ? "?since=" + encodeURIComponent(cursor) : ""),
        );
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
  const groups = useMemo(() => {
    const terms =
      mode === "list"
        ? normalizeSearch(query).trim().split(/\s+/).filter(Boolean)
        : [];
    const groups: Record<ProjectFilter, ProjectRow[]> = {
      all: [],
      decision: [],
      working: [],
      interrupted: [],
      waiting: [],
      draft: [],
      delivered: [],
      archived: [],
    };
    for (const row of rows ?? []) {
      if (terms.length) {
        const text = normalizeSearch(
          [
            row.title,
            row.instruction,
            row.summary,
            row.nextStep,
            projectExcerpt(row),
          ].join("\n"),
        );
        if (!terms.every((term) => text.includes(term))) continue;
      }
      if (row.archived) groups.archived.push(row);
      else {
        groups.all.push(row);
        groups[row.status].push(row);
      }
    }
    return groups;
  }, [mode, query, rows]);
  const { all: current, decision: decisions } = groups;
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
    return <ProjectCard key={p.id} project={p} onOpen={onOpen} />;
  }

  return (
    <main
      className="project-dashboard overflow-auto min-w-0"
      aria-labelledby="projects-heading"
    >
      <div className="project-body mx-auto d-flex flex-column gap-7">
        <header className="d-flex align-items-center gap-3">
          <button
            className="mobile-only btn-text theme-secondary btn-sm"
            onClick={onMenu}
            aria-label="ナビゲーションを開く"
            aria-controls="sidebar"
            aria-expanded={sidebarOpen}
          >
            <Icon name="menu" />
          </button>
          <h1 id="projects-heading" className="text-xl fw-bold me-auto mb-0">
            {dashboardTitles[mode]}
          </h1>
          <button
            className={
              current.length
                ? "btn-outline theme-secondary text-nowrap"
                : "btn-solid theme-primary text-nowrap"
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
            className="d-flex align-items-center gap-3 fg-success text-break m-0"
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
              <ProjectSection title="回答待ち" count={decisions.length}>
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
              </ProjectSection>
            )}
            {stopped.length > 0 && (
              <ProjectSection title="対応が必要" count={stopped.length}>
                {stopped.map(card)}
              </ProjectSection>
            )}
            {current.length === 0 && (
              <section className="d-flex flex-column gap-5 align-items-center text-center py-10 fg-2">
                <Icon name="folder" />
                <h2 className="text-lg fw-semibold mb-0">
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
              <ProjectSection title="最近の完了">
                {recent.map(card)}
              </ProjectSection>
            )}
            {!!current.length && (
              <nav
                aria-label="ほかのプロジェクト"
                className="d-flex gap-3 flex-wrap"
              >
                {groups.delivered.length > 4 && (
                  <button
                    className="btn-text theme-secondary btn-sm"
                    onClick={() =>
                      onNavigate("?projects=list&filter=delivered")
                    }
                  >
                    完了したプロジェクトをすべて見る
                  </button>
                )}
                {groups.working.length > 0 && (
                  <button
                    className="btn-subtle theme-primary fg-emphasis-primary btn-sm"
                    onClick={() => onNavigate("?projects=list&filter=working")}
                  >
                    進行中の{groups.working.length}件を見る
                  </button>
                )}
                <button
                  className="btn-text theme-secondary btn-sm"
                  onClick={() => onNavigate("?projects=list")}
                >
                  一覧を開く <Icon name="right" />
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
            <div className="d-flex flex-column gap-4 mb-4">
              <div className="project-search d-grid gap-3 align-items-center">
                <div
                  className="input-group min-w-0"
                  role="search"
                  aria-label="プロジェクトの検索"
                >
                  <span className="input-group-text">
                    <Icon name="search" />
                  </span>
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
                  className="form-control form-control-sm project-filter-select"
                  aria-label="表示対象"
                  value={filter}
                  onChange={(event) =>
                    filterList(event.target.value as ProjectFilter, query)
                  }
                >
                  {projectFilters.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label} ({groups[value].length})
                    </option>
                  ))}
                </select>
                <a
                  className="btn-text theme-secondary btn-sm text-nowrap px-2"
                  href="?projects=activity"
                  onClick={(event) =>
                    followLink(event, () => onNavigate("?projects=activity"))
                  }
                >
                  <Icon name="timeline" /> 活動履歴
                </a>
              </div>
              <div
                className="portfolio-filter d-flex flex-wrap gap-2"
                role="group"
                aria-label="表示対象"
              >
                {projectFilters.map(([value, label]) => (
                  <button
                    key={value}
                    className={
                      filter === value
                        ? "btn-subtle theme-primary fg-emphasis-primary btn-sm"
                        : "btn-text theme-secondary btn-sm"
                    }
                    aria-pressed={filter === value}
                    onClick={() => filterList(value, query)}
                  >
                    {label}{" "}
                    <span className="text-xs">{groups[value].length}</span>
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
              <div className="py-6 mb-0 text-center fg-2" role="status">
                {query.trim() ? (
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
              <p className="py-6 mb-0 text-center fg-2">
                会話本文を検索するには、検索語を200文字以内にしてください。
              </p>
            ) : (
              query.trim() && (
                <div className="accordion accordion-sm mt-5">
                  <Disclosure
                    label="すべてのプロジェクトの会話本文を検索"
                    open={searchHistory}
                    onToggle={(event) =>
                      setSearchHistory(event.currentTarget.open)
                    }
                  >
                    {searchHistory && (
                      <SessionSearchResults
                        query={query}
                        scope="project"
                        onSelect={onOpenSource}
                      />
                    )}
                  </Disclosure>
                </div>
              )
            )}
          </section>
        )}
      </div>
    </main>
  );
}
