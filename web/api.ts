import type { PendingQuestion } from "../src/choices.js";
import type { LongCommand } from "../src/long-command.js";
import type { ConversationUsage } from "../src/usage.js";
import type { ModelSelection } from "../src/state.js";
import type { ModelEffort } from "../src/settings.js";

export type Message = {
  role: string;
  model?: string;
  visibleInTranscript: boolean;
  content: string;
  reasoning: string;
  isError: boolean;
  toolName: string | null;
  toolCallId: string | null;
  toolCalls: { id: string; name: string; argsText: string }[];
  images?: { url: string }[];
  timestamp?: number;
};
export type Entry = { id: number; messages: Message[] };
export type Conversation = {
  id: string;
  title: string;
  status: string;
  detail: string;
  skillNotice?: string;
  updatedAt: number;
  modelConfigId?: string;
  model?: string;
  parentId?: string;
  forkEntry?: number;
  branchSource?: { entryId: number; mode: "fork" | "edit" | "regenerate" };
  managedProject?: boolean;
  pinned?: boolean;
  archived?: boolean;
};
export type View = {
  timeline?: import("../src/project-timeline.js").TimelinePage;
  project?: import("../src/projects.js").ProjectRow & {
    brief: string;
    currentInstruction?: string;
  };
  work?: import("../src/parallel-work.js").WorkView[];
  conversation: Conversation;
  transcript: Entry[];
  usage: ConversationUsage;
  cursor: unknown;
  modelConfigured: boolean;
  pendingInputs: number;
  question?: PendingQuestion;
  command?: ReturnType<LongCommand["snapshot"]>;
  progress: {
    generating: boolean;
    partial: string;
    reasoning: string;
    tools: {
      callId: string;
      name: string;
      status: "pending" | "running" | "done";
      output: string;
    }[];
  };
};
export type Files = {
  files: { path: string; size: number }[];
  truncated?: boolean;
};
export type MemoryNote = {
  id: string;
  text: string;
  source?: { sessionId: string; entryId?: number };
  createdAt: number;
  updatedAt: number;
  revision: number;
};
export type HistoryResults = {
  matches: {
    sessionId: string;
    title: string;
    entryId: number;
    role: string;
    text: string;
    timestamp: number;
  }[];
  cursor: string | null;
};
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
  for (let attempt = 0; attempt < 2; attempt++) {
    const sentCsrf = csrf;
    const response = await fetch(path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(method === "GET" ? {} : { "X-CSRF-Token": sentCsrf }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
export async function fetchTimelinePost(
  session: string,
  id: number,
  signal: AbortSignal,
) {
  const page = await api<import("../src/project-timeline.js").TimelinePage>(
    `/api/conversations/${session}/timeline?before=${id + 1}&limit=1`,
    "GET",
    undefined,
    signal,
  );
  const post = page.posts[0];
  if (post?.id !== id) throw new Error("投稿が見つかりません");
  return post;
}

// Persist request identity, never message text or attachment contents. A lost response reuses the same ID.
export async function requestId(key: string, body: unknown): Promise<string> {
  const digest = Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(body)),
      ),
    ),
  )
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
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
export async function upload(id: string, file: File): Promise<string> {
  if (file.size > 20 * 1024 * 1024) throw new Error("添付は1件20 MiBまでです");
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768)
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  const data = btoa(binary);
  const result = await api<{ path: string }>(
    `/api/conversations/${id}/uploads`,
    "POST",
    {
      requestId: await requestId(`upload-${id}-${file.name}`, {
        name: file.name,
        data,
      }),
      name: file.name,
      data,
    },
  );
  return result.path;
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

export type ModelOptions = {
  catalog: string[];
  catalogs?: Record<string, string[]>;
  models: {
    id: string;
    name: string;
    model?: string;
    provider?: string;
    available: boolean;
    catalog?: string[];
    effortLevels?: Record<string, ModelEffort[]>;
    efforts?: Record<string, ModelEffort>;
    error?: string;
  }[];
  initialModel: string | null;
  autoAvailable?: boolean;
  recentModels: ModelSelection[];
};

export function modelChoiceId(modelId: string, model?: string) {
  return JSON.stringify([modelId, model]);
}

export const autoModelChoiceId = modelChoiceId("auto", "auto");

export type ModelChoice = {
  id: string;
  name: string;
  group: string;
  connectionId: string;
  model: string;
  available: boolean;
  effort?: ModelEffort;
  effortLevels?: ModelEffort[];
};

export const effortLabels: Record<ModelEffort, string> = {
  off: "オフ",
  minimal: "最小",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "非常に高い",
  max: "最大",
};

export function modelChoices(options: ModelOptions): ModelChoice[] {
  const manual = options.models
    .filter((connection) => connection.available)
    .flatMap((connection) =>
      [
        ...new Set(
          connection.catalog ?? [
            ...(connection.model ? [connection.model] : []),
            ...(options.catalogs?.[connection.provider ?? "openai"] ??
              options.catalog),
          ],
        ),
      ].map((model) => ({
        id: modelChoiceId(connection.id, model),
        name: model,
        group: connection.name,
        connectionId: connection.id,
        model,
        available: connection.available,
        effort: connection.efforts?.[model],
        effortLevels: connection.effortLevels?.[model],
      })),
    );
  return options.autoAvailable
    ? [
        {
          id: autoModelChoiceId,
          name: "Auto",
          group: "自動選択",
          connectionId: "auto",
          model: "auto",
          available: true,
        },
        ...manual,
      ]
    : manual;
}
