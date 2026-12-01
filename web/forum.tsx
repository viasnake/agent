import { useId, useLayoutEffect, useRef, useState } from "react";
import type { MemorySource } from "./memory.js";
import { ThreadActions, type ThreadActionProps } from "./sessions.js";
import { SessionSearchResults } from "./search.js";
import { useListLocation } from "./workspace-nav.js";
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

// Section order prioritizes questions and interrupted work in the thread index.
const sectionByStatus = {
  decision: "対応が必要",
  interrupted: "対応が必要",
  working: "進行中・未完了",
  waiting: "進行中・未完了",
  delivered: "完了・返信済み",
  answered: "完了・返信済み",
  draft: "未投稿・履歴",
  history: "未投稿・履歴",
} satisfies Record<WorkspaceThread["status"], string>;
const threadSections = [...new Set(Object.values(sectionByStatus))];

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

type MenuTarget = { thread: WorkspaceThread; trigger: HTMLButtonElement };

function ThreadIndexRow({
  thread,
  open,
  menuId,
  expanded,
  disabled,
  onMenu,
}: {
  thread: WorkspaceThread;
  open: (id: string) => void;
  menuId: string;
  expanded: boolean;
  disabled: boolean;
  onMenu: (target: MenuTarget | null) => void;
}) {
  const { notice, status } = thread;
  const excerpt =
    (status === "decision" && thread.question?.question) ||
    (status === "interrupted" && thread.detail) ||
    thread.lastReport ||
    notice?.text ||
    thread.summary;
  const members = thread.members;
  const reported = members.filter(
    (member) => member.status === "reported",
  ).length;
  const unread = hasUnreadPost(thread);
  const iconLabel =
    (thread.pinned ? "ピン留め · " : "") + (unread ? "未読" : "既読");
  const lastActor =
    thread.lastPoster &&
    (thread.lastPoster.name || actors[thread.lastPoster.actor]);
  return (
    <tr
      className="forum-row"
      data-session-id={thread.id}
      data-pinned={thread.pinned || undefined}
      data-unread={unread || undefined}
    >
      <th scope="row" className="forum-subject">
        <div className="forum-topic">
          <span className="forum-icon" title={iconLabel}>
            <Icon name={thread.pinned ? "pin" : "chat"} />
            <span className="visually-hidden">{iconLabel}</span>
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
        {status === "working" && members.length > 0 && (
          <small className="forum-progress">
            担当報告 {reported}/{members.length}
          </small>
        )}
      </td>
      <td className="forum-count">
        <span className="topic-count">{thread.postCount}</span>
        <span className="forum-mobile-unit"> 投稿</span>
      </td>
      <td className="forum-latest">
        <PostTime at={thread.lastPostedAt ?? thread.updatedAt} />
        {lastActor && <small>{lastActor}</small>}
      </td>
      <td className="forum-actions">
        <button
          type="button"
          className="forum-more btn-text theme-secondary btn-sm icon-button"
          aria-label={`「${thread.title}」の操作`}
          title="スレッドの操作"
          aria-haspopup="dialog"
          aria-expanded={expanded}
          aria-controls={expanded ? menuId : undefined}
          disabled={disabled}
          onClick={(event) =>
            onMenu(expanded ? null : { thread, trigger: event.currentTarget })
          }
        >
          <Icon name="more" />
        </button>
      </td>
    </tr>
  );
}

export function ThreadIndex({
  threads,
  open,
  onOpenSource,
  searchRevision,
  disabled,
  onDelete,
  onUpdate,
}: ThreadActionProps & {
  threads: WorkspaceThread[];
  searchRevision: number;
  open: (id: string) => void;
  onOpenSource: (source: MemorySource) => Promise<void>;
}) {
  const { filter, query, page: requestedPage, change } = useListLocation();
  const view = {
    filter: Object.hasOwn(filters, filter)
      ? (filter as Filter)
      : ("all" as const),
    query,
    page: requestedPage,
  };
  const index = useRef<HTMLElement>(null);
  const menuId = useId();
  const [menu, setMenu] = useState<MenuTarget | null>(null);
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
  const searchTerm = view.query.trim();
  const text = searchTerm.toLocaleLowerCase();
  const searchPosts =
    view.filter === "all" && !!searchTerm && searchTerm.length <= 200;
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
        Number(!!b.pinned) - Number(!!a.pinned) ||
        (b.lastPostedAt ?? b.updatedAt) - (a.lastPostedAt ?? a.updatedAt) ||
        b.updatedAt - a.updatedAt ||
        a.id.localeCompare(b.id),
    );
  const pages = Math.ceil(visible.length / pageSize);
  const page = Math.min(view.page, Math.max(1, pages));
  const first = (page - 1) * pageSize;
  // Group the complete result before paging so newer replies cannot bury a question.
  const sections =
    view.filter === "all"
      ? threadSections.map((label) => ({
          label,
          rows: visible.filter(
            ({ status }) => sectionByStatus[status] === label,
          ),
        }))
      : [{ label: "", rows: visible }];
  let offset = 0;
  const pageSections = sections.map(({ label, rows }) => {
    const start = Math.max(0, first - offset);
    const end = Math.max(0, first + pageSize - offset);
    offset += rows.length;
    return { label, rows: rows.slice(start, end) };
  });
  // Restore focus after React has applied the confirmed change and reordered the rows.
  const focusThread = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = focusThread.current;
    if (menu || disabled || !id) return;
    focusThread.current = null;
    if (document.activeElement !== document.body) return;
    const list = index.current;
    const target =
      list?.querySelector<HTMLButtonElement>(
        `[data-session-id="${CSS.escape(id)}"] .forum-more`,
      ) ??
      list?.querySelector<HTMLInputElement>('input[type="search"]') ??
      list;
    target?.focus({ preventScroll: true });
  }, [menu, disabled]);
  function closeMenu(restoreFocus: boolean) {
    if (!menu) return;
    if (restoreFocus) focusThread.current = menu.thread.id;
    setMenu((active) => (active === menu ? null : active));
  }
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
      aria-label="スレッドの検索と一覧"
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
          search="スレッド一覧を検索"
          placeholder={
            view.filter === "all"
              ? "件名・本文・担当で検索"
              : "件名・報告・担当で検索"
          }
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
              <th
                scope="col"
                aria-sort={
                  view.filter === "all" ||
                  visible.some((thread) => thread.pinned)
                    ? undefined
                    : "descending"
                }
              >
                最終更新
              </th>
              <th scope="col">
                <span className="visually-hidden">操作</span>
              </th>
            </tr>
          </thead>
          {pageSections.map(({ label, rows }) =>
            rows.length > 0 ? (
              <tbody key={label} aria-label={label || undefined}>
                {label && (
                  <tr className="forum-section">
                    <th scope="rowgroup" colSpan={5}>
                      {label}
                    </th>
                  </tr>
                )}
                {rows.map((thread) => (
                  <ThreadIndexRow
                    key={thread.id}
                    thread={thread}
                    open={open}
                    menuId={menuId}
                    disabled={disabled}
                    expanded={menu?.thread.id === thread.id}
                    onMenu={setMenu}
                  />
                ))}
              </tbody>
            ) : null,
          )}
        </table>
      ) : searchPosts && threads.length > 0 ? (
        <p className="forum-search-empty">
          件名・報告・担当に一致するスレッドはありません
        </p>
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
      {searchPosts && (
        <SessionSearchResults
          key={searchRevision}
          query={view.query}
          onSelect={onOpenSource}
        />
      )}
      {menu && (
        <ThreadActions
          key={menu.thread.id}
          id={menuId}
          thread={
            threads.find((thread) => thread.id === menu.thread.id) ??
            menu.thread
          }
          trigger={menu.trigger}
          disabled={disabled}
          canDelete={!threads.some((thread) => thread.status === "working")}
          onClose={closeMenu}
          onUpdate={onUpdate}
          onDelete={onDelete}
        />
      )}
    </section>
  );
}
