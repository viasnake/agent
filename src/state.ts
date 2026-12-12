import type { SkillVersions } from "./skills.js";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";

export type Interruption =
  | "manual"
  | "restart"
  | "model"
  | "provider"
  | "timeout"
  | "limit"
  | "stalled"
  | "unknown";
export type Conversation = {
  interruption?: Interruption;
  id: string;
  piId: ConversationId;
  title: string;
  status: "idle" | "running" | "stopping" | "interrupted";
  detail: string;
  updatedAt: number;
  deletedAt?: number;
  purgedAt?: number;
  parentId?: string;
  forkEntry?: number;
  branchSource?: { entryId: number; mode: "fork" | "edit" | "regenerate" };
  managedProject?: boolean;
  pinned?: boolean;
  archived?: boolean;
  workspaceCreated?: boolean;
  // Existing bindings are retained only to recover deletion of their worktrees.
  project?: { repositories: { key: string }[] };
  modelConfigId?: string;
  model?: string;
  effort?: ModelThinkingLevel;
  autoResolvedModel?: { connectionId: string; model: string };
  skills?: SkillVersions;
  skillNotice?: string;
  requests: number;
  deadlineAt: number | null;
};
// Only expose fields used by the browser, independent of the stored record's shape.
export function conversationView(c: Conversation) {
  return {
    id: c.id,
    title: c.title,
    status: c.status,
    detail: c.detail,
    updatedAt: c.updatedAt,
    interruption: c.interruption,
    skillNotice: c.skillNotice,
    modelConfigId: c.modelConfigId,
    model: c.model,
    effort: c.effort,
    autoResolvedModel: c.autoResolvedModel,
    parentId: c.parentId,
    forkEntry: c.forkEntry,
    branchSource: c.branchSource,
    managedProject: c.managedProject,
    pinned: c.pinned,
    archived: c.archived,
  };
}

export type State = {
  schemaVersion: 1;
  conversations: Conversation[];
  receipts?: Record<string, Receipt>;
  recentModels?: ModelSelection[];
};
type Receipt = { hash: string; id: string };
export const ReceiptDoc = defineDocFamily<Receipt, Receipt>({
  kind: "agent.request-receipt",
  version: 1,
  scope: "session",
  family: true,
  initial: (receipt) => receipt,
  checkpointWhen: () => true,
});
export type ModelSelection = {
  modelId: string;
  model: string;
  effort?: ModelThinkingLevel;
};

export function promoteRecentModel(state: State, selection: ModelSelection) {
  // Copy older selections so no Pi transaction drafts escape the commit.
  const previous = (state.recentModels ?? [])
    .filter(
      (item) =>
        item.modelId !== selection.modelId || item.model !== selection.model,
    )
    .slice(0, 2)
    .map((item) => ({ ...item }));
  const recent = [selection, ...previous];
  state.recentModels = recent;
  return recent;
}
// A new database and document kind deliberately leave the former job store untouched.
export const ConversationsDoc = defineDoc<State>({
  kind: "agent.conversations",
  version: 1,
  scope: "session",
  initial: () => ({ schemaVersion: 1, conversations: [] }),
  checkpointWhen: () => true,
});
export const DEFAULT_LIMITS = {
  modelRequests: 60,
  runSeconds: 3600,
  commandSeconds: 300,
  commandBytes: 10485760,
  fileBytes: 20971520,
};
