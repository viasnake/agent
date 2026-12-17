import type { Provider } from "@earendil-works/pi-ai";
import type { ConversationId, Extension } from "@earendil-works/pi-durable";
import type { Config } from "../config/config.js";
import type { LongCommand } from "../execution/long-command.js";
import type { sharedCredentials } from "../credentials/work.js";
import type { openSshAgent } from "../credentials/ssh-agent.js";

export type SkillDraft = { name: string; content: string; summary: string };
export type SkillWrite = SkillDraft & { revision?: string };
export type SkillMaintenance = {
  ticket: string;
  catalog: Map<string, string | null>;
  draft?: SkillWrite;
};
export type Active = {
  id: string;
  piId: ConversationId;
  model: {
    binding: Provider;
    provider: string;
    model: string;
    configId?: string;
    contextWindow: number;
    acceptsImages: boolean;
    draft: (
      prompt: string,
      signal: AbortSignal,
    ) => Promise<import("@earendil-works/pi-ai").AssistantMessage>;
    specialist: (
      system: string,
      prompt: string,
      signal: AbortSignal,
    ) => Promise<import("@earendil-works/pi-ai").AssistantMessage>;
    search?: Extension;
  };
  extensions: Extension[];
  limits: Config["limits"];
  signers: Set<Awaited<ReturnType<typeof openSshAgent>>>;
  version: number;
  timer: NodeJS.Timeout;
  credentials: ReturnType<typeof sharedCredentials>;
  controller: AbortController;
  command?: LongCommand;
  // Only a delegation or report commits the current input to the work timeline.
  pendingDirective?: { revision: number; text: string };
  projectDispatch?: AbortController;
  projectFollowup?: { version: number; evidence: Set<string> };
  skillMaintenance?: SkillMaintenance;
  deadlineAt: number;
};
