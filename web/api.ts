import type { AgentService } from "../src/service.js";

export type View = Awaited<ReturnType<AgentService["view"]>>;
export type Conversation = View["conversation"];
export type Entry = View["transcript"][number];
export type Message = Entry["messages"][number];
export type Files = Awaited<ReturnType<AgentService["files"]>>;
export type MemoryNote = Awaited<
  ReturnType<AgentService["memory"]["list"]>
>[number];
export type HistoryResults = Pick<
  Awaited<ReturnType<AgentService["memory"]["search"]>>,
  "matches" | "cursor"
>;
export type SearchResults = Awaited<ReturnType<AgentService["search"]>>;

export function historyPage(id: string, cursor: string) {
  return api<Awaited<ReturnType<AgentService["history"]>>>(
    `/api/conversations/${id}?cursor=${cursor}`,
  );
}

// Pi pages arrive newest first. Keep this order on overlap, preferring live entries.
export function mergeEntries(newer: Entry[], older: Entry[]) {
  if (!newer.length) return older;
  const first = newer.at(-1)!.id;
  return newer.concat(older.filter((entry) => entry.id < first));
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
let csrf = "";
export function setCsrf(value: string) {
  csrf = value;
}
let reconnecting: Promise<void> | undefined;
export async function renewBrowserSession() {
  reconnecting ??= api<{ csrf: string }>("/api/session")
    .then((session) => setCsrf(session.csrf))
    .finally(() => {
      reconnecting = undefined;
    });
  await reconnecting;
}
export async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const payload =
    body instanceof File
      ? { type: "application/octet-stream", data: body }
      : { type: "application/json", data: JSON.stringify(body) };
  for (let attempt = 0; attempt < 2; attempt++) {
    const sentCsrf = csrf;
    const response = await fetch(path, {
      method,
      headers: {
        "Content-Type": payload.type,
        ...(method === "GET" ? {} : { "X-CSRF-Token": sentCsrf }),
      },
      body: payload.data,
      ...(signal ? { signal } : {}),
    });
    const value = await response.json();
    // Only this pre-handler rejection proves no mutation was admitted. Never
    // replay transport failures or provider authentication errors automatically.
    if (
      attempt === 0 &&
      path !== "/api/session" &&
      response.status === 401 &&
      value.code === "session_expired"
    ) {
      if (csrf === sentCsrf) await renewBrowserSession();
      continue;
    }
    if (!response.ok)
      throw new ApiError(response.status, value.error ?? "操作に失敗しました");
    return value as T;
  }
  throw new Error("接続を更新できませんでした");
}
async function sha256(data: BufferSource) {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

// Persist only the digest and request ID so a manual retry after a lost response is safe.
export async function requestId(key: string, body: unknown): Promise<string> {
  const digest = await sha256(new TextEncoder().encode(JSON.stringify(body)));
  const stored = sessionStorage.getItem(`agent-request-${key}`);
  if (stored) {
    const value = JSON.parse(stored);
    if (value.digest === digest) return value.id;
  }
  const id = crypto.randomUUID();
  sessionStorage.setItem(
    `agent-request-${key}`,
    JSON.stringify({ digest, id }),
  );
  return id;
}
export function forget(key: string) {
  sessionStorage.removeItem(`agent-request-${key}`);
}
async function upload(id: string, file: File, key: string): Promise<string> {
  if (file.size > 20 * 1024 * 1024) throw new Error("添付は1件20 MiBまでです");
  const name = file.name;
  const hash = await sha256(await file.arrayBuffer());
  const query = new URLSearchParams({
    name,
    requestId: await requestId(key, { name, hash }),
  });
  const result = await api<{ path: string }>(
    `/api/conversations/${id}/uploads?${query}`,
    "POST",
    file,
  );
  return result.path;
}
export async function sendMessage(
  id: string,
  text: string,
  files: File[],
  project?: import("../src/projects.js").ProjectInput,
) {
  const keys = files.map((_, index) => `upload-${id}-${index}`);
  const paths: string[] = [];
  for (const [index, file] of files.entries())
    paths.push(await upload(id, file, keys[index]!));
  const content = paths.length
    ? { text: `${text}\n\n添付：\n${paths.join("\n")}`, attachments: paths }
    : { text };
  const body = project ? { ...content, project } : content;
  const key = `message-${id}`;
  await api(`/api/conversations/${id}/messages`, "POST", {
    requestId: await requestId(key, body),
    ...body,
  });
  forget(key);
  for (const key of keys) forget(key);
}
export const statuses: Record<string, string> = {
  idle: "応答終了",
  running: "実行中",
  stopping: "停止中",
  interrupted: "中断",
};
export function fileSize(size: number) {
  return size < 1024 ? `${size} B` : `${(size / 1024).toFixed(1)} KiB`;
}

export type ModelOptions = Awaited<
  ReturnType<AgentService["conversationModelOptions"]>
>;

export function modelChoiceId(modelId: string, model?: string) {
  return JSON.stringify([modelId, model]);
}

export const autoModelChoiceId = modelChoiceId("auto", "auto");

export function modelChoices(options: ModelOptions) {
  const manual = options.models
    .filter((connection) => connection.available)
    .flatMap((connection) =>
      connection.catalog.map((model) => ({
        id: modelChoiceId(connection.id, model),
        name: model,
        group: connection.name,
        connectionId: connection.id,
        model,
        efforts: connection.efforts[model] ?? [],
      })),
    );
  const choices = options.autoAvailable
    ? [
        {
          id: autoModelChoiceId,
          name: "Auto",
          group: "自動選択",
          connectionId: "auto",
          model: "auto",
          efforts: options.autoEfforts,
        },
        ...manual,
      ]
    : manual;
  return choices.map((choice) => {
    const effort = options.recentModels.find(
      (item) =>
        item.modelId === choice.connectionId && item.model === choice.model,
    )?.effort;
    return {
      ...choice,
      recentEffort:
        effort && choice.efforts.includes(effort) ? effort : undefined,
    };
  });
}
