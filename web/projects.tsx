import { useEffect, useState } from "react";
import type { WorkspaceOverview, WorkspaceThread } from "../src/workspace.js";
import { api } from "./api.js";
import { ThreadIndex } from "./forum.js";
import { Icon } from "./icons.js";

export function ThreadIndexPage({
  sidebarOpen,
  onOpen,
  onNew,
  onMenu,
}: {
  sidebarOpen: boolean;
  onOpen: (id: string) => void;
  onNew: () => void;
  onMenu: () => void;
}) {
  const [threads, setThreads] = useState<WorkspaceThread[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    async function refresh() {
      if (document.hidden || loading) return;
      loading = true;
      try {
        const result = await api<WorkspaceOverview>(
          "/api/workspace",
          "GET",
          undefined,
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setThreads(result.threads);
          setError("");
        }
      } catch (e) {
        if (!controller.signal.aborted)
          setError(
            e instanceof Error ? e.message : "スレッドを取得できませんでした",
          );
      } finally {
        loading = false;
      }
    }
    void refresh();
    const timer = setInterval(refresh, 3500);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [attempt]);
  return (
    <main className="project-dashboard" aria-labelledby="threads-heading">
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
          <h1 id="threads-heading">スレッド</h1>
          <button
            className="forum-create btn-solid theme-primary"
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
              onClick={() => setAttempt((value) => value + 1)}
            >
              再読み込み
            </button>
          </p>
        )}
        {!threads && !error && <p role="status">スレッドを読み込み中…</p>}
        {threads && <ThreadIndex threads={threads} open={onOpen} />}
      </div>
    </main>
  );
}
