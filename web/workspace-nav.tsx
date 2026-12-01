import { useSyncExternalStore, type MouseEvent } from "react";
import { Icon } from "./icons.js";

export const workspaceViews = {
  board: { label: "掲示板", icon: "board" },
  inbox: { label: "受信箱", icon: "inbox" },
  documents: { label: "成果物", icon: "library" },
  activity: { label: "更新履歴", icon: "timeline" },
} as const;
export type WorkspaceView = keyof typeof workspaceViews;

export function workspaceView(query: URLSearchParams): WorkspaceView {
  const isThread =
    query.has("thread") || query.has("project") || query.has("new");
  const value = isThread
    ? query.get("from")
    : (query.get("view") ?? query.get("projects"));
  return value && Object.hasOwn(workspaceViews, value)
    ? (value as WorkspaceView)
    : "board";
}

function withListLocation(query: URLSearchParams, view: WorkspaceView) {
  const origin = new URLSearchParams(location.search);
  if (view !== "activity" && workspaceView(origin) === view) {
    for (const name of ["filter", "q", "page"]) {
      const value = origin.get(name);
      if (value) query.set(name, value);
    }
  }
  return "?" + query;
}

export function workspaceUrl(view: WorkspaceView) {
  return "?view=" + view;
}

export function workspaceReturnUrl(view: WorkspaceView) {
  return withListLocation(new URLSearchParams({ view }), view);
}

const locationChanges = new EventTarget();

export function navigate(search: string, replace = false) {
  if (location.search === search) return;
  if (replace)
    history.replaceState(history.state, "", location.pathname + search);
  else history.pushState(null, "", location.pathname + search);
  locationChanges.dispatchEvent(new Event("change"));
}

function subscribeLocation(listener: () => void) {
  locationChanges.addEventListener("change", listener);
  window.addEventListener("popstate", listener);
  return () => {
    locationChanges.removeEventListener("change", listener);
    window.removeEventListener("popstate", listener);
  };
}

/** Keep the list a thread was opened from available to Back, reload and new tabs. */
export function useListLocation(view: WorkspaceView) {
  const search = useSyncExternalStore(subscribeLocation, () => location.search);
  const params = new URLSearchParams(search);
  const page = Number(params.get("page"));
  return {
    filter: params.get("filter") ?? "all",
    query: params.get("q") ?? "",
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    change(next: { filter: string; query: string; page: number }) {
      const url = new URLSearchParams({ view });
      if (next.filter !== "all") url.set("filter", next.filter);
      if (next.query) url.set("q", next.query);
      if (next.page > 1) url.set("page", String(next.page));
      navigate("?" + url, true);
    },
  };
}

export function threadUrl(id: string | null, from: WorkspaceView) {
  const query = new URLSearchParams(id ? { thread: id } : { new: "" });
  if (from !== "board") query.set("from", from);
  return withListLocation(query, from);
}

export function followLink(
  event: MouseEvent<HTMLAnchorElement>,
  open: () => void,
) {
  if (
    event.button ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  open();
}

export function WorkspaceNav({
  current,
  drawerOpen,
  insideThread,
  onOpen,
}: {
  current?: WorkspaceView;
  insideThread: boolean;
  drawerOpen: boolean;
  onOpen: (view: WorkspaceView) => void;
}) {
  return (
    <nav
      className="workspace-nav"
      aria-label="ワークスペース"
      inert={drawerOpen}
    >
      {(Object.keys(workspaceViews) as WorkspaceView[]).map((view) => (
        <a
          href={workspaceUrl(view)}
          className="portal-tab"
          key={view}
          title={workspaceViews[view].label}
          aria-label={workspaceViews[view].label}
          aria-current={
            view === current ? (insideThread ? "location" : "page") : undefined
          }
          onClick={(event) => followLink(event, () => onOpen(view))}
        >
          <Icon name={workspaceViews[view].icon} />
          <span className="portal-tab-label">{workspaceViews[view].label}</span>
        </a>
      ))}
    </nav>
  );
}
