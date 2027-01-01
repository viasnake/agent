import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { SettingsStore, ModelConfig } from "../config/settings.js";
import type { McpStatus } from "../mcp/remote.js";
import type { WorkFile } from "../execution/protocol.js";
import type { Memory } from "../memory/store.js";
import type { ModelSelection, conversationView } from "../sessions/state.js";
import type { transcriptEntries } from "../sessions/transcript.js";
import type { ProjectRow } from "../projects/state.js";
import type { TimelinePage } from "../projects/timeline.js";
import type { WorkView } from "../parallel/state.js";
import type { ConversationUsage } from "../sessions/usage.js";
import type { PendingQuestion } from "../sessions/choices.js";
import type { proposedSetup } from "../sessions/setup.js";
import type { CommandState } from "../execution/long-command.js";

type SettingsView = ReturnType<SettingsStore["public"]>;
export type PublicSettings = Omit<SettingsView, "models" | "mcp"> & {
  pending: boolean;
  models: (SettingsView["models"][number] & { status: string })[];
  mcp: (SettingsView["mcp"][number] & { status: McpStatus })[];
};
export type ModelOptions = {
  models: (Pick<ModelConfig, "id" | "provider"> & {
    name: string;
    available: boolean;
    catalog: string[];
    error?: string;
    efforts: Record<string, ModelThinkingLevel[]>;
  })[];
  autoAvailable: boolean;
  autoEfforts: ModelThinkingLevel[];
  recentModels: ModelSelection[];
};
export type MemoryNote = Omit<
  Memory,
  "requestHash" | "sourceSessionIds" | "deleted"
>;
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
export type SearchResults = {
  matches: { entryId: number; role: string; text: string }[];
  cursor: string | null;
};
export type Files = { files: WorkFile[]; truncated: boolean };
export type HistoryPage = {
  transcript: ReturnType<typeof transcriptEntries>;
  cursor: string | null;
};
export type View = HistoryPage & {
  conversation: ReturnType<typeof conversationView>;
  project?: ProjectRow & { brief: string; currentInstruction?: string };
  timeline?: TimelinePage;
  work: WorkView[];
  usage: ConversationUsage;
  modelConfigured: boolean;
  pendingInputs: string[];
  question?: PendingQuestion;
  setup?: ReturnType<typeof proposedSetup>;
  command?: {
    id: string;
    state: CommandState;
    output: string;
    exitCode?: number;
  };
  progress: {
    generating: boolean;
    compacting: boolean;
    reasoning: string;
    partial: string;
    note?: string;
    tools: { callId: string; name: string; status: string; output: string }[];
  };
};
