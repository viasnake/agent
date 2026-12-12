import { SessionSearchResults } from "./search.js";
import type { MemorySource } from "../settings/memory.js";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { statuses, type Conversation } from "../api/client.js";
import { Icon } from "../components/icons.js";

type SessionAction = { session: Conversation; kind: "rename" | "delete" };
type ActionCallbacks = {
  onRename: (session: Conversation, title: string) => Promise<void>;
  onDelete: (session: Conversation) => Promise<void>;
  onUpdate: (
    session: Conversation,
    change: { pinned?: boolean; archived?: boolean },
  ) => Promise<void>;
};

export function SessionList({
  sessions,
  selected,
  disabled,
  onSelect,
  onRename,
  onOpenSource,
  onDelete,
  onUpdate,
}: ActionCallbacks & {
  sessions: Conversation[];
  selected: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
  onOpenSource: (source: MemorySource) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const deleteDisabled = sessions.some(
    (session) => session.status === "running" || session.status === "stopping",
  );
  const actions = useSessionActions({
    disabled,
    deleteDisabled,
    onRename,
    onUpdate,
    onDelete,
  });
  const visible = useMemo(
    () =>
      sessions
        .filter(
          (session) =>
            !session.managedProject &&
            (query.trim() || !!session.archived === archived) &&
            session.title
              .toLocaleLowerCase()
              .includes(query.trim().toLocaleLowerCase()),
        )
        .sort(
          (a, b) =>
            Number(!!b.pinned) - Number(!!a.pinned) ||
            b.updatedAt - a.updatedAt,
        ),
    [sessions, query, archived],
  );
  function group(time: number) {
    const date = new Date(time),
      today = new Date();
    const yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    return date.toDateString() === today.toDateString()
      ? "今日"
      : date.toDateString() === yesterday.toDateString()
        ? "昨日"
        : "以前";
  }
  const groupLabel = (session: Conversation) =>
    session.pinned ? "ピン留め" : group(session.updatedAt);
  return (
    <>
      <div className="session-list-controls d-flex align-items-center gap-2 mt-5">
        <label className="input-group input-group-sm min-w-0">
          <span className="input-group-text">
            <Icon name="search" />
          </span>
          <input
            type="search"
            className="form-control"
            aria-label="チャットを検索"
            placeholder="チャットを検索"
            maxLength={200}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <button
          className="btn-text theme-secondary btn-sm icon-button"
          aria-label={archived ? "アーカイブ以外を表示" : "アーカイブを表示"}
          title={archived ? "チャット一覧に戻る" : "アーカイブ"}
          aria-pressed={archived}
          disabled={!!query.trim()}
          onClick={() => setArchived(!archived)}
        >
          <Icon name="archive" />
        </button>
      </div>
      <nav
        id="conversations"
        className="flex-fill min-h-0 overflow-y-auto overflow-x-hidden"
        aria-label="チャット一覧"
      >
        {!!query.trim() && <h2 className="sidebar-label">チャット名</h2>}
        {visible.map((session, index) => (
          <div key={session.id}>
            {!query.trim() &&
              (!index ||
                groupLabel(visible[index - 1]!) !== groupLabel(session)) && (
                <h2 className="sidebar-label">{groupLabel(session)}</h2>
              )}
            <div
              className={`session-row d-flex align-items-center rounded-5 my-2 ${session.id === selected ? "selected bg-3 fg-body" : "fg-1"}`}
              data-session-id={session.id}
            >
              <button
                className="conversation-item btn-text theme-secondary text-sm bg-transparent border-0 gap-3 ps-4 pe-3 min-w-0 flex-fill justify-content-start"
                aria-label={session.title}
                aria-current={session.id === selected ? "true" : undefined}
                title={session.title}
                disabled={disabled}
                onClick={() => onSelect(session.id)}
              >
                <Icon name={session.pinned ? "pin" : "chat"} />
                <span className="text-truncate">{session.title}</span>
                {session.status !== "idle" && (
                  <span
                    className={`status-dot ${session.status}`}
                    aria-label={statuses[session.status]}
                  />
                )}
              </button>
              {actions.button(session, true)}
            </div>
          </div>
        ))}
        {!visible.length && (
          <p className="session-list-empty">
            {query ? "一致するチャット名はありません" : "チャットはありません"}
          </p>
        )}
        {!!query.trim() && (
          <SessionSearchResults
            scope="chat"
            query={query}
            onSelect={async (source) => {
              await onOpenSource(source);
              setQuery("");
            }}
          />
        )}
      </nav>
      {actions.overlay}
    </>
  );
}

export function SessionActions({
  session,
  ...props
}: ActionCallbacks & {
  session: Conversation;
  disabled: boolean;
  deleteDisabled: boolean;
}) {
  const actions = useSessionActions(props);
  return (
    <>
      {actions.button(session)}
      {actions.overlay}
    </>
  );
}

function useSessionActions({
  disabled,
  deleteDisabled,
  onRename,
  onDelete,
  onUpdate,
}: ActionCallbacks & {
  disabled: boolean;
  deleteDisabled: boolean;
}) {
  const [action, setAction] = useState<SessionAction | null>(null);
  const [target, setTarget] = useState<Conversation | null>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [menuVersion, setMenuVersion] = useState(0);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  useLayoutEffect(() => {
    if (!menuVersion || !target || !menu.current || !trigger.current) return;
    menu.current.showPopover();
    const anchor = trigger.current.getBoundingClientRect();
    const bounds = menu.current.getBoundingClientRect();
    setPosition({
      left: Math.max(
        8,
        Math.min(anchor.right - bounds.width, innerWidth - bounds.width - 8),
      ),
      top: Math.max(
        8,
        Math.min(anchor.bottom + 6, innerHeight - bounds.height - 8),
      ),
    });
  }, [menuVersion, target]);
  useEffect(() => {
    const close = () => menu.current?.hidePopover();
    window.addEventListener("resize", close);
    const list = document.getElementById("conversations");
    list?.addEventListener("scroll", close);
    return () => {
      window.removeEventListener("resize", close);
      list?.removeEventListener("scroll", close);
    };
  }, []);
  function choose(kind: SessionAction["kind"]) {
    menu.current?.hidePopover();
    if (target) setAction({ session: target, kind });
  }
  function button(session: Conversation, inList = false) {
    return (
      <button
        className={`${inList ? "session-more " : ""}btn-text theme-secondary btn-sm icon-button`}
        aria-label={`「${session.title}」の操作`}
        title={session.managedProject ? "プロジェクトの操作" : "チャットの操作"}
        aria-haspopup="dialog"
        aria-controls={target?.id === session.id ? menuId : undefined}
        aria-expanded={target?.id === session.id}
        disabled={disabled}
        onClick={(event) => {
          trigger.current = event.currentTarget;
          setTarget(session);
          setMenuVersion((value) => value + 1);
        }}
      >
        <Icon name="more" />
      </button>
    );
  }
  const kindLabel = target?.managedProject ? "プロジェクト" : "チャット";
  const overlay = (
    <>
      {target &&
        createPortal(
          <div
            ref={menu}
            id={menuId}
            popover="auto"
            role="dialog"
            aria-label={kindLabel + "の操作"}
            className="session-popover"
            onToggle={(event) => {
              if (event.newState === "closed") {
                setTarget(null);
                if (document.activeElement === document.body)
                  trigger.current?.focus({ preventScroll: true });
              }
            }}
            style={position}
          >
            <button
              className="btn-text theme-secondary"
              autoFocus
              disabled={disabled}
              onClick={() => choose("rename")}
            >
              <Icon name="edit" />
              名前を変更
            </button>
            <button
              className="btn-text theme-secondary"
              disabled={disabled}
              onClick={() => {
                menu.current?.hidePopover();
                void onUpdate(target, { pinned: !target.pinned });
              }}
            >
              <Icon name="pin" />
              {target.pinned ? "ピン留めを外す" : "ピン留め"}
            </button>
            <button
              className="btn-text theme-secondary"
              disabled={
                disabled ||
                target.status === "running" ||
                target.status === "stopping"
              }
              onClick={() => {
                menu.current?.hidePopover();
                void onUpdate(target, { archived: !target.archived });
              }}
            >
              <Icon name="archive" />
              {target.archived ? "アーカイブから戻す" : "アーカイブ"}
            </button>
            <button
              className="btn-text theme-danger"
              disabled={disabled || deleteDisabled}
              onClick={() => choose("delete")}
            >
              <Icon name="trash" />
              {kindLabel}を削除
            </button>
            <a
              className="btn-text theme-secondary"
              href={`/api/conversations/${target.id}/export`}
              download
              onClick={() => menu.current?.hidePopover()}
            >
              <Icon name="down" />
              会話を保存
            </a>
          </div>,
          document.body,
        )}
      {action && (
        <SessionDialog
          action={action}
          deleteDisabled={deleteDisabled}
          onClose={() => {
            setAction(null);
            if (trigger.current?.isConnected)
              trigger.current.focus({ preventScroll: true });
            else
              document
                .getElementById("message")
                ?.focus({ preventScroll: true });
          }}
          onSubmit={(title) =>
            action.kind === "rename"
              ? onRename(action.session, title)
              : onDelete(action.session)
          }
        />
      )}
    </>
  );
  return { button, overlay };
}

function SessionDialog({
  action,
  deleteDisabled,
  onClose,
  onSubmit,
}: {
  action: SessionAction;
  deleteDisabled: boolean;
  onClose: () => void;
  onSubmit: (title: string) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(action.session.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const heading = useId();
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const deleting = action.kind === "delete";
  const kindLabel = action.session.managedProject ? "プロジェクト" : "チャット";
  return createPortal(
    <dialog
      className="session-dialog"
      ref={dialog}
      aria-labelledby={heading}
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || !title.trim() || (deleting && deleteDisabled)) return;
          setBusy(true);
          setError("");
          try {
            await onSubmit(title.trim());
            dialog.current?.close();
          } catch (error) {
            setError(
              error instanceof Error
                ? error.message
                : "操作を完了できませんでした",
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2 id={heading}>{deleting ? kindLabel + "を削除" : "名前を変更"}</h2>
        {deleting ? (
          <>
            <p className="session-dialog-title">{action.session.title}</p>
            <p>
              {action.session.managedProject
                ? "会話、進捗履歴、作業ファイルを削除します。"
                : "会話と作業ファイルを削除します。"}
            </p>
          </>
        ) : (
          <label className="form-label">
            {kindLabel}名
            <input
              className="form-control"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={200}
              required
              autoFocus
              disabled={busy}
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
        )}
        {error && (
          <p role="alert" className="fg-danger">
            {error}
          </p>
        )}
        <footer>
          <button
            type="button"
            className="btn-outline theme-secondary"
            autoFocus={deleting}
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            キャンセル
          </button>
          <button
            type="submit"
            className={`btn-solid ${deleting ? "theme-danger" : "theme-primary"}`}
            disabled={busy || !title.trim() || (deleting && deleteDisabled)}
          >
            {busy ? "処理中…" : deleting ? "削除" : "保存"}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
