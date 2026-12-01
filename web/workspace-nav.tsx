import { useSyncExternalStore, type MouseEvent } from "react";

export const threadIndexUrl = "?view=threads";

function listLocation(search: string) {
  const params = new URLSearchParams(search);
  const oldView =
    params.get("from") ?? params.get("view") ?? params.get("projects");
  const oldRegister =
    oldView === "inbox" || oldView === "documents" || oldView === "activity";
  const page = Number(params.get("page"));
  return {
    // The old delivery types and register paging were local to those lists.
    filter:
      oldView === "documents" || oldView === "activity"
        ? "all"
        : (params.get("filter") ?? "all"),
    query: params.get("q") ?? "",
    page: !oldRegister && Number.isSafeInteger(page) && page > 0 ? page : 1,
  };
}

function withListLocation(
  url: URLSearchParams,
  list = listLocation(location.search),
) {
  if (list.filter !== "all") url.set("filter", list.filter);
  if (list.query) url.set("q", list.query);
  if (list.page > 1) url.set("page", String(list.page));
  return "?" + url;
}

export function threadIndexReturnUrl() {
  return withListLocation(new URLSearchParams(threadIndexUrl));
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

/** Keep the thread list available to Back, reload and new tabs. */
export function useListLocation() {
  const search = useSyncExternalStore(subscribeLocation, () => location.search);
  return {
    ...listLocation(search),
    change(next: ReturnType<typeof listLocation>) {
      navigate(
        withListLocation(new URLSearchParams(threadIndexUrl), next),
        true,
      );
    },
  };
}

export function threadUrl(id: string | null) {
  return withListLocation(
    new URLSearchParams(id ? { thread: id } : { new: "" }),
  );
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
