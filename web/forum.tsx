import { useRef, useSyncExternalStore } from "react";
import { navigate, subscribeLocation } from "./workspace-nav.js";
import type { WorkspaceThread } from "../src/workspace.js";
import { Icon } from "./icons.js";
import { actors } from "./project-timeline.js";
import {
  hasUnreadPost,
  ListToolbar,
  PostTime,
  ThreadLink,
} from "./workspace-list.js";
import "./forum.css";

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

const filters = {
  all: "すべて",
  unread: "未読",
  decision: "回答待ち",
  open: "未完了",
  delivered: "完了",
  archived: "アーカイブ",
} as const;
type Filter = keyof typeof filters;
const pageSize = 25;

function boardLocation(search: string) {
  const params = new URLSearchParams(search);
  const filter = params.get("filter");
  const page = Number(params.get("page"));
  return {
    filter:
      filter && Object.hasOwn(filters, filter)
        ? (filter as Filter)
        : ("all" as const),
    query: params.get("q") ?? "",
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
  };
}

function ThreadIndexRow({
  thread,
  open,
}: {
  thread: WorkspaceThread;
  open: (id: string) => void;
}) {
  const { notice, status } = thread;
  const excerpt =
    (status === "decision" && thread.question?.question) ||
    (status === "interrupted" && thread.detail) ||
    thread.lastReport ||
    notice?.text ||
    thread.summary;
  const unread = hasUnreadPost(thread);
  const lastActor =
    thread.lastPoster &&
    (thread.lastPoster.name || actors[thread.lastPoster.actor]);
  return (
    <tr className="forum-row" data-unread={unread || undefined}>
      <th scope="row" className="forum-subject">
        <div className="forum-topic">
          <span className="forum-icon" title={unread ? "未読" : "既読"}>
            <Icon name="chat" />
            <span className="visually-hidden">{unread ? "未読" : "既読"}</span>
          </span>
          <div className="forum-copy">
            <ThreadLink id={thread.id} onOpen={open}>
              {thread.title}
            </ThreadLink>
            {excerpt && excerpt !== thread.title && (
              <p className="forum-excerpt">{excerpt}</p>
            )}
            {status === "working" &&
              thread.nextStep &&
              thread.nextStep !== excerpt && (
                <p className="forum-next">
                  <span>次の作業</span> {thread.nextStep}
                </p>
              )}
          </div>
        </div>
      </th>
      <td className="forum-status">
        <span className={"project-state state-" + status}>
          {projectStatusLabels[status]}
        </span>
      </td>
      <td className="forum-count">
        <span className="topic-count">{thread.postCount}</span>
        <span className="forum-mobile-unit"> 投稿</span>
      </td>
      <td className="forum-latest">
        <PostTime at={thread.lastPostedAt ?? thread.updatedAt} />
        {lastActor && <small>{lastActor}</small>}
      </td>
    </tr>
  );
}

export function ForumIndex({
  threads,
  open,
}: {
  threads: WorkspaceThread[];
  open: (id: string) => void;
}) {
  const search = useSyncExternalStore(subscribeLocation, () => location.search);
  const view = boardLocation(search);
  const index = useRef<HTMLElement>(null);
  function change(next: typeof view) {
    const url = new URL(location.href);
    url.searchParams.delete("projects");
    url.searchParams.set("view", "board");
    for (const [key, value] of [
      ["filter", next.filter === "all" ? "" : next.filter],
      ["q", next.query],
      ["page", next.page === 1 ? "" : String(next.page)],
    ] as const) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    navigate(url.search, true);
  }
  const current = threads.filter((thread) => !thread.archived);
  const groups = {
    all: current,
    unread: current.filter(hasUnreadPost),
    decision: current.filter((thread) => thread.status === "decision"),
    open: current.filter((thread) =>
      ["working", "decision", "waiting", "interrupted"].includes(thread.status),
    ),
    delivered: current.filter((thread) => thread.status === "delivered"),
    archived: threads.filter((thread) => thread.archived),
  };
  const text = view.query.trim().toLocaleLowerCase();
  const visible = groups[view.filter]
    .filter(
      (thread) =>
        !text ||
        [
          thread.title,
          thread.summary,
          thread.lastReport,
          thread.nextStep,
          thread.notice?.text,
          thread.question?.question,
          ...thread.members.map((m) => m.role),
        ].some((s) => s?.toLocaleLowerCase().includes(text)),
    )
    .sort(
      (a, b) =>
        (b.lastPostedAt ?? b.updatedAt) - (a.lastPostedAt ?? a.updatedAt) ||
        b.updatedAt - a.updatedAt ||
        a.id.localeCompare(b.id),
    );
  const pages = Math.ceil(visible.length / pageSize);
  const page = Math.min(view.page, Math.max(1, pages));
  const first = (page - 1) * pageSize;
  function movePage(next: number) {
    change({ ...view, page: next });
    index.current?.focus({ preventScroll: true });
    index.current?.scrollIntoView({ block: "start" });
  }
  return (
    <section
      ref={index}
      tabIndex={-1}
      className="workspace-list forum-index"
      aria-label="掲示板のスレッド"
    >
      {threads.length > 0 && (
        <ListToolbar
          label="表示するスレッド"
          options={(Object.keys(filters) as Filter[]).map((value) => ({
            value,
            label: filters[value],
            count: groups[value].length,
          }))}
          value={view.filter}
          onSelect={(filter) => change({ ...view, filter, page: 1 })}
          search="掲示板を検索"
          placeholder="件名・報告・担当で検索"
          query={view.query}
          onSearch={(query) => change({ ...view, query, page: 1 })}
        />
      )}
      {visible.length ? (
        <table className="forum-table" aria-label="スレッド一覧">
          <thead>
            <tr>
              <th scope="col">スレッド</th>
              <th scope="col">状態</th>
              <th scope="col">投稿数</th>
              <th scope="col" aria-sort="descending">
                最終更新
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.slice(first, first + pageSize).map((thread) => (
              <ThreadIndexRow key={thread.id} thread={thread} open={open} />
            ))}
          </tbody>
        </table>
      ) : (
        <div className="forum-empty">
          <p>
            {threads.length
              ? "該当するスレッドはありません"
              : "スレッドはまだありません"}
          </p>
          {!threads.length ? (
            <span>「スレッドを作成」から最初の依頼を投稿できます。</span>
          ) : (
            (view.query || view.filter !== "all") && (
              <button
                type="button"
                className="portal-link"
                onClick={() => change({ query: "", filter: "all", page: 1 })}
              >
                絞り込みを解除
              </button>
            )
          )}
        </div>
      )}
      {pages > 1 && (
        <nav className="forum-pages" aria-label="スレッド一覧のページ">
          <span>
            {visible.length} 件中 {first + 1}–
            {Math.min(first + pageSize, visible.length)} 件
          </span>
          <button
            type="button"
            className="btn-outline theme-secondary btn-sm"
            onClick={() => movePage(page - 1)}
            disabled={page === 1}
          >
            前へ
          </button>
          <button
            type="button"
            className="btn-outline theme-secondary btn-sm"
            onClick={() => movePage(page + 1)}
            disabled={page === pages}
          >
            次へ
          </button>
        </nav>
      )}
    </section>
  );
}
