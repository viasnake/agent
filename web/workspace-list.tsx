import type { WorkspaceThread } from "../src/workspace.js";
import type { ReactNode } from "react";
import { followLink, threadUrl, workspaceView } from "./workspace-nav.js";
import { Icon } from "./icons.js";

const time = new Intl.DateTimeFormat("ja-JP", {
  hour: "2-digit",
  minute: "2-digit",
});
const dateTime = new Intl.DateTimeFormat("ja-JP", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const fullStamp = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "medium",
  timeStyle: "short",
});

export function hasUnreadPost(thread: WorkspaceThread) {
  return !!thread.notice && thread.notice.id > thread.readThrough;
}

export function PostTime({ at }: { at: number }) {
  const posted = new Date(at),
    today = new Date();
  const title = fullStamp.format(posted);
  return (
    <time dateTime={posted.toISOString()} title={title} aria-label={title}>
      {posted.toDateString() === today.toDateString()
        ? time.format(posted)
        : posted.getFullYear() === today.getFullYear()
          ? dateTime.format(posted)
          : title}
    </time>
  );
}

export function ThreadLink({
  id,
  onOpen,
  className,
  children,
}: {
  id: string;
  onOpen: (id: string) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <a
      className={className}
      href={threadUrl(id, workspaceView(new URLSearchParams(location.search)))}
      onClick={(event) => followLink(event, () => onOpen(id))}
    >
      {children}
    </a>
  );
}

export function ListToolbar<T extends string>({
  label,
  options,
  value,
  onSelect,
  search,
  placeholder = search,
  query,
  onSearch,
}: {
  label: string;
  options: { value: T; label: string; count?: number }[];
  value: T;
  onSelect: (value: T) => void;
  search: string;
  placeholder?: string;
  query: string;
  onSearch: (query: string) => void;
}) {
  return (
    <div className="list-toolbar">
      <div className="list-filters" role="group" aria-label={label}>
        {options.map((item) => (
          <button
            type="button"
            key={item.value}
            aria-pressed={item.value === value}
            onClick={() => onSelect(item.value)}
          >
            {item.label}
            {item.count !== undefined && (
              <>
                {" "}
                <span>{item.count}</span>
              </>
            )}
          </button>
        ))}
      </div>
      <label className="list-search">
        <Icon name="search" />
        <input
          type="search"
          aria-label={search}
          placeholder={placeholder}
          value={query}
          onChange={(event) => onSearch(event.target.value)}
        />
      </label>
    </div>
  );
}
