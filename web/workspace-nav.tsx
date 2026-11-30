import { Icon } from "./icons.js";

export const workspaceViews = {
  home: { label: "ホーム", icon: "home" },
  inbox: { label: "受信箱", icon: "inbox" },
  board: { label: "掲示板", icon: "board" },
  documents: { label: "成果物", icon: "library" },
  activity: { label: "更新履歴", icon: "timeline" },
} as const;
export type WorkspaceView = keyof typeof workspaceViews;

export function workspaceView(query: URLSearchParams): WorkspaceView {
  const isThread = query.has("thread") || query.has("project");
  const value = isThread
    ? query.get("from")
    : (query.get("view") ?? query.get("projects"));
  return value && Object.hasOwn(workspaceViews, value)
    ? (value as WorkspaceView)
    : isThread
      ? "board"
      : "home";
}

export function threadUrl(id: string, from: WorkspaceView) {
  const query = new URLSearchParams({ thread: id });
  if (from !== "board") query.set("from", from);
  return "?" + query;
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
        <button
          type="button"
          className="portal-tab"
          key={view}
          title={workspaceViews[view].label}
          aria-label={workspaceViews[view].label}
          aria-current={
            view === current ? (insideThread ? "location" : "page") : undefined
          }
          onClick={() => onOpen(view)}
        >
          <Icon name={workspaceViews[view].icon} />
          <span className="portal-tab-label">{workspaceViews[view].label}</span>
        </button>
      ))}
    </nav>
  );
}
