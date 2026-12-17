import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import { z } from "zod";
import { DEFAULT_LIMITS } from "./state.js";

export const setupTool = "propose_setup";
// Only closed choices and bounded numbers can cross from a model into a
// settings draft. In particular, never accept a URL, command or credential.
export const setupInput = z
  .object({
    target: z.enum([
      "openai",
      "chatgpt",
      "github-copilot",
      "anthropic",
      "google",
      "google-vertex",
      "amazon-bedrock",
      "auto",
      "mcp",
      "credentials",
      "git",
      "network",
      "skills",
      "memory",
      "agent",
    ]),
    modelRequests: z.int().min(1).max(DEFAULT_LIMITS.modelRequests).optional(),
    runSeconds: z.int().min(1).max(DEFAULT_LIMITS.runSeconds).optional(),
    commandSeconds: z
      .int()
      .min(1)
      .max(DEFAULT_LIMITS.commandSeconds)
      .optional(),
  })
  .strict()
  .refine((v) => v.target === "agent" || Object.keys(v).length === 1);

const setupDetails = z
  .object({ revision: z.int().nonnegative(), proposal: setupInput })
  .strict();

export function proposedSetup(
  entries: readonly EntryRecord[],
  conversationId: ConversationId,
  revision: number,
) {
  for (const entry of entries) {
    for (const message of [...(entry.model ?? [])].reverse()) {
      if (message.role === "user") return;
      if (
        message.role === "toolResult" &&
        message.toolName === setupTool &&
        !message.isError &&
        entry.conversationId === conversationId
      ) {
        const result = setupDetails.safeParse(message.details);
        if (result.success && result.data.revision === revision)
          return { ...result.data.proposal, revision };
        return;
      }
    }
  }
}
