import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { WorkspaceThread } from "../src/workspace.js";
import { Icon } from "./icons.js";

export type ThreadActionProps = {
  disabled: boolean;
  onUpdate: (
    id: string,
    change: { title?: string; pinned?: boolean; archived?: boolean },
  ) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
};

type DialogKind = "rename" | "delete";

export function ThreadActions({
  thread,
  trigger,
  id,
  canDelete,
  disabled,
  onClose,
  onUpdate,
  onDelete,
}: ThreadActionProps & {
  thread: WorkspaceThread;
  trigger: HTMLButtonElement;
  id: string;
  canDelete: boolean;
  onClose: (restoreFocus: boolean) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const submitter = useRef<HTMLElement | null>(null);
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = busy || disabled;

  useLayoutEffect(() => {
    const node = menu.current;
    if (!node || dialog) return;
    node.showPopover();
    const reposition = () => {
      const anchor = trigger.getBoundingClientRect();
      const bounds = node.getBoundingClientRect();
      const left = Math.min(
        anchor.right - bounds.width,
        innerWidth - bounds.width - 8,
      );
      const top =
        anchor.bottom + bounds.height + 6 <= innerHeight - 8
          ? anchor.bottom + 6
          : anchor.top - bounds.height - 6;
      node.style.left = Math.max(8, left) + "px";
      node.style.top = Math.max(8, top) + "px";
    };
    reposition();
    node
      .querySelector<HTMLButtonElement>("button:enabled")
      ?.focus({ preventScroll: true });
    const resize = new ResizeObserver(reposition);
    resize.observe(node);
    window.addEventListener("resize", reposition);
    document.addEventListener("scroll", reposition, true);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", reposition);
      document.removeEventListener("scroll", reposition, true);
    };
  }, [trigger, dialog]);

  useLayoutEffect(() => {
    // A failed DELETE response can arrive after polling has removed the row.
    // Preserve the confirmation in that case so the deletion can be retried.
    if (!trigger.isConnected && !busy && !(dialog === "delete" && error))
      onClose(true);
  });

  useLayoutEffect(() => {
    if (error && document.activeElement === document.body)
      submitter.current?.focus({ preventScroll: true });
  }, [error]);

  async function run(action: () => Promise<void>) {
    if (locked) return;
    submitter.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setBusy(true);
    setError("");
    try {
      await action();
      onClose(true);
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "操作を完了できませんでした",
      );
    } finally {
      setBusy(false);
    }
  }

  if (dialog) {
    return (
      <SessionDialog
        id={id}
        kind={dialog}
        thread={thread}
        busy={busy}
        disabled={locked || (dialog === "delete" && !canDelete)}
        error={error}
        onClose={() => onClose(true)}
        onSubmit={(title) =>
          void run(() =>
            dialog === "rename"
              ? onUpdate(thread.id, { title })
              : onDelete(thread.id),
          )
        }
      />
    );
  }
  return createPortal(
    <div
      ref={menu}
      id={id}
      popover="auto"
      role="dialog"
      aria-label="スレッドの操作"
      className="session-popover"
      onToggle={(event) => {
        if (event.newState === "closed")
          onClose(document.activeElement === document.body);
      }}
    >
      <button
        className="btn-text theme-secondary"
        disabled={locked}
        onClick={() => {
          setError("");
          setDialog("rename");
        }}
      >
        <Icon name="edit" />
        名前を変更
      </button>
      <button
        className="btn-text theme-secondary"
        disabled={locked}
        onClick={() =>
          void run(() => onUpdate(thread.id, { pinned: !thread.pinned }))
        }
      >
        <Icon name="pin" />
        {thread.pinned ? "ピン留めを外す" : "ピン留め"}
      </button>
      <button
        className="btn-text theme-secondary"
        disabled={locked || thread.status === "working"}
        onClick={() =>
          void run(() => onUpdate(thread.id, { archived: !thread.archived }))
        }
      >
        <Icon name="archive" />
        {thread.archived ? "アーカイブから戻す" : "アーカイブ"}
      </button>
      <button
        className="btn-text theme-danger"
        disabled={locked || !canDelete}
        onClick={() => {
          setError("");
          setDialog("delete");
        }}
      >
        <Icon name="trash" />
        スレッドを削除
      </button>
      <a
        className="btn-text theme-secondary"
        href={`/api/conversations/${thread.id}/export`}
        download
        onClick={() => onClose(true)}
      >
        <Icon name="down" />
        会話を保存
      </a>
      {error && (
        <p role="alert" className="fg-danger">
          {error}
        </p>
      )}
    </div>,
    document.body,
  );
}

function SessionDialog({
  id,
  kind,
  thread,
  busy,
  disabled,
  error,
  onClose,
  onSubmit,
}: {
  id: string;
  kind: DialogKind;
  thread: WorkspaceThread;
  busy: boolean;
  disabled: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (title: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(thread.title);
  const heading = useId();
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const deleting = kind === "delete";
  const canSubmit = !disabled && (deleting || !!title.trim());
  return createPortal(
    <dialog
      id={id}
      className="session-dialog"
      ref={dialog}
      aria-labelledby={heading}
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) onSubmit(title.trim());
        }}
      >
        <h2 id={heading}>{deleting ? "スレッドを削除" : "名前を変更"}</h2>
        {deleting ? (
          <p className="session-dialog-title">{thread.title}</p>
        ) : (
          <label className="form-label">
            スレッド名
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
            disabled={!canSubmit}
          >
            {busy ? "処理中…" : deleting ? "削除" : "保存"}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
