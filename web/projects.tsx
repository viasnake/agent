import type {
  WorkspaceDocument,
  WorkspaceOverview,
  WorkspaceThread,
} from "../src/workspace.js";
import { Documents, Inbox } from "./workspace-mail.js";
import { ForumIndex } from "./forum.js";
import { workspaceViews, type WorkspaceView } from "./workspace-nav.js";
import { RecentPosts } from "./project-timeline.js";
import type { PortfolioPost } from "../src/project-timeline.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectRow } from "../src/projects.js";
import { api, forget, requestId } from "./api.js";
import { Icon } from "./icons.js";
import { useNotify } from "./notifications.js";

export { projectStatusLabels } from "./forum.js";

export function ProjectDashboard({
  mode,
  sidebarOpen,
  onOpen,
  onNew,
  onMenu,
}: {
  onOpen: (id: string) => void;
  onNew: () => void;
  onMenu: () => void;
  mode: WorkspaceView;
  sidebarOpen: boolean;
}) {
  const notify = useNotify();
  const [activity, setActivity] = useState<PortfolioPost[] | null>(null);
  const [rows, setRows] = useState<WorkspaceThread[] | null>(null),
    [error, setError] = useState(""),
    [answerError, setAnswerError] = useState(""),
    [busy, setBusy] = useState<string | null>(null);
  const [documents, setDocuments] = useState<WorkspaceDocument[] | null>(null);
  const showDocuments = mode === "documents";
  const showActivity = mode === "activity";
  const alive = useRef(false),
    generation = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      const result = await api<WorkspaceOverview>(
        "/api/workspace" + (showDocuments ? "?documents=1" : ""),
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
  }, [showActivity, showDocuments]);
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
      notify(`「${p.title}」に回答しました`);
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
  return (
    <main className="project-dashboard" aria-labelledby="projects-heading">
      <div className="project-body">
        <header className="projects-header">
          <button
            className="mobile-only btn-text theme-secondary btn-sm"
            onClick={onMenu}
            aria-label="スレッド一覧を開く"
            aria-expanded={sidebarOpen}
            aria-controls="sidebar"
          >
            <Icon name="menu" />
          </button>
          <h1 id="projects-heading">{workspaceViews[mode].label}</h1>
          <button
            className={
              (mode === "board" ? "forum-create" : "mobile-compose") +
              " btn-solid theme-primary"
            }
            onClick={onNew}
          >
            <Icon name="plus" /> スレッドを作成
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
            {mode === "board" && <ForumIndex threads={rows} open={onOpen} />}
            {mode === "inbox" && (
              <Inbox
                threads={rows}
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
          </>
        )}
      </div>
    </main>
  );
}
