import { useEffect, useState } from "react";
import type { WorkspaceOverview, WorkspaceThread } from "../src/workspace.js";
import { api } from "./api.js";
import { ThreadIndex } from "./forum.js";
import { Icon } from "./icons.js";
import type { MemorySource } from "./memory.js";
import type { ThreadActionProps } from "./sessions.js";

export function ThreadIndexPage({
  disabled,
  onUpdate,
  onDelete,
  onOpenSource,
  onOpen,
  onNew,
}: ThreadActionProps & {
  onOpenSource: (source: MemorySource) => Promise<void>;
  onOpen: (id: string) => void;
  onNew: () => void;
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
          <h1 id="threads-heading">スレッド</h1>
          <button
            className="forum-create btn-solid theme-primary"
            disabled={disabled}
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
        {threads && (
          <ThreadIndex
            threads={threads}
            searchRevision={attempt}
            open={onOpen}
            disabled={disabled}
            onOpenSource={onOpenSource}
            onUpdate={async (id, change) => {
              await onUpdate(id, change);
              setThreads(
                (rows) =>
                  rows?.map((row) =>
                    row.id === id ? { ...row, ...change } : row,
                  ) ?? null,
              );
              setAttempt((value) => value + 1);
            }}
            onDelete={async (id) => {
              await onDelete(id);
              setThreads(
                (rows) => rows?.filter((row) => row.id !== id) ?? null,
              );
              setAttempt((value) => value + 1);
            }}
          />
        )}
      </div>
    </main>
  );
}
