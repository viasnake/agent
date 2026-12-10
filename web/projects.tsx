import { ProjectLink } from "./project-link.js";
import { SessionSearchResults } from "./search.js";
import type { MemorySource } from "./memory.js";
import { ProjectAnswer, ProjectDeliverable } from "./project-response.js";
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
  draft: "依頼前",
};
const memberLabels = {
  queued: "待機中",
  running: "作業中",
  reported: "報告済み",
  failed: "実行失敗",
  interrupted: "中断",
};
function StateLabel({ status }: { status: ProjectRow["status"] }) {
  return (
    <span className={"project-state state-" + status}>
      <i />
      {projectStatusLabels[status]}
    </span>
  );
}
export function ProjectTeamStatus({
  project: p,
  showSummary = true,
}: {
  project: ProjectRow;
  showSummary?: boolean;
}) {
  const hasReview = !!(p.evidence || p.assessment);
  if (!p.members.length && !hasReview && !(showSummary && p.summary))
    return null;
  return (
    <details className="project-team-detail">
      <summary>
        <span>
          {p.members.length
            ? `作業分担 ${p.members.length} 件`
            : hasReview
              ? "検証記録"
              : "進捗"}
        </span>
        {p.members.length > 0 && (
          <span className="team-names">
            {p.members.map((member) => member.role).join("・")}
          </span>
        )}
        <Icon name="chevron" />
      </summary>
      {p.assessment && (
        <p>
          <strong>レビュー </strong>
          {p.assessment.verdict === "checking"
            ? "確認中"
            : p.assessment.verdict === "revise"
              ? "進行役へ差し戻し"
              : "確認済み"}
          {p.assessment.reason && " · " + p.assessment.reason}
        </p>
      )}
      {p.assessment &&
        "sources" in p.assessment &&
        p.assessment.sources?.map(({ label, quote }) => (
          <blockquote className="work-source" key={quote}>
            <strong>{label}</strong>
            {quote}
          </blockquote>
        ))}
      {showSummary && p.summary && <p>{p.summary}</p>}
      {p.evidence && (
        <p>
          <strong>根拠 </strong>
          {p.evidence}
        </p>
      )}
      <ul>
        {p.members.map((m) => (
          <li key={m.id}>
            <b>{m.role}</b> · {memberLabels[m.status]}
            <div>{m.task}</div>
            {m.status === "running" && <div>{m.activity}</div>}
            {m.report && <p>{m.report}</p>}
            {m.check && (
              <details>
                <summary>テスト{m.check.passed ? "成功" : "失敗"}</summary>
                <pre>
                  {m.check.command && "$ " + m.check.command + "\n"}
                  {m.check.output || "出力なし"}
                </pre>
              </details>
            )}
            {m.file && (
              <a
                href={`/api/conversations/${p.id}/download?path=${encodeURIComponent(m.file)}`}
              >
                パッチを保存
              </a>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
const updatedTime = new Intl.DateTimeFormat("ja-JP", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function projectExcerpt(p: ProjectRow) {
  if (p.status === "decision" && p.question) return p.question.question;
  if (p.status === "interrupted" && p.detail) return p.detail;
  if (p.assessment?.verdict === "revise") return p.assessment.reason;
  if (p.status === "working" && p.nextStep) return p.nextStep;
  return p.summary || (p.instruction !== p.title ? p.instruction : "");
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
  useEffect(() => {
    if (focusProject && document.activeElement === document.body)
      returnLink.current?.focus();
  }, [focusProject]);
  return (
    <table className="project-list" aria-label="プロジェクト一覧">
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
                  onOpen={onOpen}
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
                {excerpt && <p>{excerpt}</p>}
              </th>
              <td>
                <StateLabel status={p.status} />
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
  onOpen: (id: string) => void;
}) {
  const sent = p.status === "delivered";
  const note =
    p.status === "interrupted"
      ? p.detail
      : p.assessment?.verdict === "revise"
        ? p.assessment.reason
        : p.summary || (p.instruction !== p.title ? p.instruction : "");
  const updated = new Date(p.updatedAt);
  const patches = sent ? p.members.filter((m) => m.file) : [];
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
      {showStatus && <StateLabel status={p.status} />}
      {note && <p className="portfolio-summary">{note}</p>}
      {p.status === "working" && p.nextStep && (
        <p className="work-next">
          <strong>次の作業</strong>
          {p.nextStep}
        </p>
      )}
      {p.deliveryPost && (
        <ProjectDeliverable
          key={p.deliveryPost}
          session={p.id}
          postId={p.deliveryPost}
        />
      )}
      {patches.map((m) => (
        <a
          className="work-file"
          key={m.id}
          href={`/api/conversations/${p.id}/download?path=${encodeURIComponent(m.file!)}`}
        >
          <Icon name="file" />
          {patches.length > 1 ? m.role + "のパッチを保存" : "パッチを保存"}
        </a>
      ))}
      {(p.members.length > 0 ||
        (!p.deliveryPost && (p.evidence || p.assessment))) && (
        <ProjectTeamStatus project={p} showSummary={note !== p.summary} />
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
  ["active", "未完了"],
  ["delivered", "完了"],
  ["archived", "アーカイブ"],
] as const;
type ProjectFilter = (typeof projectFilters)[number][0];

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
  onOpen: (id: string) => void;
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
    [error, setError] = useState(""),
    [answerError, setAnswerError] = useState(""),
    [busy, setBusy] = useState<string | null>(null);
  function filterList(nextFilter: ProjectFilter, nextQuery: string) {
    const params = new URLSearchParams({ projects: "list" });
    if (nextFilter !== "all") params.set("filter", nextFilter);
    if (nextQuery) params.set("q", nextQuery);
    onNavigate("?" + params.toString(), true);
  }
  const showActivity = mode === "activity";
  const alive = useRef(false),
    generation = useRef(0);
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
        const { projects } = await api<{ projects: ProjectRow[] }>(
          "/api/project-dashboard",
        );
        if (current()) setRows(projects);
      }
      if (current()) setError("");
    } catch (e) {
      if (alive.current && version === generation.current)
        setError(e instanceof Error ? e.message : "進捗を取得できませんでした");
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
      if (alive.current) await currentRefresh.current();
      setBusy(null);
    }
  }
  const terms =
    mode === "list"
      ? normalizeSearch(query).trim().split(/\s+/).filter(Boolean)
      : [];
  const all = (rows ?? []).filter((p) => {
    if (!terms.length) return true;
    const text = normalizeSearch(
      [p.title, p.instruction, p.summary, projectExcerpt(p)].join("\n"),
    );
    return terms.every((term) => text.includes(term));
  });
  const current = all.filter((p) => !p.archived),
    decisions = current.filter((p) => p.status === "decision"),
    groups = {
      all: current,
      decision: decisions,
      active: current.filter((p) => p.status !== "delivered"),
      delivered: current.filter((p) => p.status === "delivered"),
      archived: all.filter((p) => p.archived),
    };
  const visible = groups[filter];
  const working = current.filter((p) => p.status === "working"),
    stopped = current.filter(
      (p) => p.status === "interrupted" || p.status === "waiting",
    ),
    drafts = current.filter((p) => p.status === "draft");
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
            className="btn-solid theme-primary"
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
        {mode === "home" && answerError && <p role="alert">{answerError}</p>}
        {!rows && !showActivity && !error && (
          <p role="status">進捗を読み込み中…</p>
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
                {decisions.map((p) => (
                  <article className="decision-request" key={p.id}>
                    <ProjectLink
                      className="project-link"
                      id={p.id}
                      onOpen={onOpen}
                    >
                      {p.title}
                      <Icon name="right" />
                    </ProjectLink>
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
              </section>
            )}
            {current.length === 0 ? (
              <section className="work-blank">
                <Icon name="chat" />
                <h2>プロジェクトはまだありません</h2>
              </section>
            ) : (
              <div className="work-columns">
                <section
                  aria-labelledby="work-running-heading"
                  className="work-column"
                >
                  <h2 id="work-running-heading">
                    <Icon name="fork" />
                    進行中 <span>{working.length}</span>
                  </h2>
                  {working.length ? (
                    working.map(card)
                  ) : (
                    <p className="work-empty">
                      進行中のプロジェクトはありません
                    </p>
                  )}
                  {stopped.length > 0 && (
                    <section className="work-stopped">
                      <h2>
                        要確認 <span>{stopped.length}</span>
                      </h2>
                      {stopped.map(card)}
                    </section>
                  )}
                  {drafts.length > 0 && (
                    <section className="work-stopped">
                      <h2>
                        依頼前 <span>{drafts.length}</span>
                      </h2>
                      {drafts.map(card)}
                    </section>
                  )}
                </section>
                <section
                  aria-labelledby="work-results-heading"
                  className="work-column"
                >
                  <h2 id="work-results-heading">
                    <Icon name="file" />
                    完了報告 <span>{groups.delivered.length}</span>
                  </h2>
                  {groups.delivered.length ? (
                    groups.delivered.slice(0, 4).map(card)
                  ) : (
                    <p className="work-empty">完了報告はまだありません</p>
                  )}
                  {groups.delivered.length > 4 && (
                    <button
                      className="btn-text theme-primary"
                      onClick={() =>
                        onNavigate("?projects=list&filter=delivered")
                      }
                    >
                      完了報告をすべて見る
                    </button>
                  )}
                </section>
              </div>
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
                {projectFilters.map(([value, label]) => (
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
                {projectFilters.map(([value, label]) => (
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
