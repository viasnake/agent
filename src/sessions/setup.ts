import {
  CompactionEntry,
  ResetEntry,
  type ConversationId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { z } from "zod";
import type { Settings } from "../config/settings.js";
import { DEFAULT_LIMITS } from "./state.js";

export const setupTool = "propose_setup";
// Only return fixed metadata. Even display names and status messages can
// contain user data. Server numbers are meaningful only at this revision.
export function setupSummary(s: Settings) {
  return {
    revision: s.revision,
    models: s.models.map(({ provider, auth, key, oauth }) => ({
      provider,
      auth,
      configured:
        auth === "oauth" ? !!oauth : auth === "adc" || auth === "aws" || !!key,
    })),
    auto: !!s.autoModel,
    mcp: s.mcp.map(({ transport, enabled }, i) => ({
      server: i + 1,
      transport,
      enabled,
    })),
    workCredentials: s.workCredentials.length,
    hasInstructions: !!s.instructions,
    limits: {
      modelRequests: s.limits.modelRequests,
      runSeconds: s.limits.runSeconds,
      commandSeconds: s.limits.commandSeconds,
    },
  };
}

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
      "amazon-bedrock-api-key",
      "instructions",
      "auto",
      "mcp",
      "credentials",
      "git",
      "network",
      "skills",
      "memory",
      "agent",
    ]),
    baseRevision: z.int().nonnegative().optional(),
    server: z.int().min(1).max(10).optional(),
    enabled: z.boolean().optional(),
    instruction: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
      .optional(),
    modelRequests: z.int().min(1).max(DEFAULT_LIMITS.modelRequests).optional(),
    runSeconds: z.int().min(1).max(DEFAULT_LIMITS.runSeconds).optional(),
    commandSeconds: z
      .int()
      .min(1)
      .max(DEFAULT_LIMITS.commandSeconds)
      .optional(),
  })
  .strict()
  .refine(
    ({ target, baseRevision, server, enabled, instruction, ...limits }) => {
      if (target !== "agent" && Object.keys(limits).length) return false;
      if (
        instruction !== undefined &&
        (target !== "instructions" || baseRevision === undefined)
      )
        return false;
      return (
        (server === undefined && enabled === undefined) ||
        (target === "mcp" &&
          baseRevision !== undefined &&
          server !== undefined &&
          enabled !== undefined)
      );
    },
  );

export function setupDraft(
  value: unknown,
  s: Settings,
  redact: (text: string) => string,
) {
  const proposal = setupInput.parse(value);
  const { baseRevision, server, instruction } = proposal;
  if (baseRevision !== undefined && baseRevision !== s.revision)
    throw new Error(
      "Settings changed. Inspect the current settings and review the request again.",
    );
  if (server !== undefined && !s.mcp[server - 1])
    throw new Error("Unknown server number. Inspect settings again.");
  if (
    instruction !== undefined &&
    (redact(instruction) !== instruction ||
      instruction.includes("[REDACTED]") ||
      s.instructions.length + (s.instructions ? 1 : 0) + instruction.length >
        16000)
  )
    throw new Error(
      "Use a short non-sensitive instruction or edit it in desktop settings.",
    );
  return { revision: s.revision, proposal };
}

const setupDetails = z
  .object({ revision: z.int().nonnegative(), proposal: setupInput })
  .strict();

export function proposedSetup(
  entries: readonly EntryRecord[],
  conversationId: ConversationId,
  revision: number,
) {
  for (const entry of entries) {
    if (ResetEntry.is(entry)) return;
    if (CompactionEntry.is(entry)) continue;
    for (const message of [...(entry.model ?? [])].reverse()) {
      if (message.role === "user") return;
      if (
        message.role === "toolResult" &&
        message.toolName === setupTool &&
        entry.conversationId === conversationId
      ) {
        if (message.isError) return;
        const result = setupDetails.safeParse(message.details);
        if (
          result.success &&
          result.data.revision === revision &&
          (result.data.proposal.baseRevision ?? revision) === revision
        )
          return { ...result.data.proposal, revision };
        return;
      }
    }
  }
}
