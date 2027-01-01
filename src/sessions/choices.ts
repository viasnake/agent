import { z } from "zod";
import type { Message } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  ResetEntry,
  type ConversationId,
  type EntryRecord,
} from "@earendil-works/pi-durable";

export const questionTool = "request_user_input";
const optionLabel = z.string().trim().min(1).max(200);
const shortInfo = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
const option = z.union([
  optionLabel,
  z
    .object({
      label: optionLabel,
      description: z.string().trim().min(1).max(400),
      info: z
        .object({ name: shortInfo, detail: shortInfo.optional() })
        .strict()
        .optional(),
    })
    .strict(),
]);
function labelOf(value: z.infer<typeof option>) {
  return typeof value === "string" ? value : value.label;
}
export const questionInput = z
  .object({
    question: z.string().trim().min(1).max(1000),
    context: z.string().trim().min(1).max(600).optional(),
    options: z.array(option).min(2).max(5),
    recommendation: z
      .object({
        index: z.number().int(),
        reason: z.string().trim().max(300).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    ({ options }) => new Set(options.map(labelOf)).size === options.length,
  );
const entryId = z.number().int().positive();
export const choiceInput = z.union([
  z.object({ entryId, option: z.number().int().min(0).max(4) }).strict(),
  z.object({ entryId, answer: z.string().trim().min(1).max(2000) }).strict(),
]);
export type Choice = z.infer<typeof choiceInput>;
export function presentQuestion(input: z.infer<typeof questionInput>) {
  const suggestion = input.recommendation;
  const optionInfo = input.options.map((choice) =>
    typeof choice === "string" ? null : (choice.info ?? null),
  );
  return {
    ...(suggestion?.reason &&
    suggestion.index >= 0 &&
    suggestion.index < input.options.length
      ? {
          recommendation: {
            index: suggestion.index,
            reason: suggestion.reason,
          },
        }
      : {}),
    question: input.question,
    ...(input.context && { context: input.context }),
    options: input.options.map(labelOf),
    ...(optionInfo.some(Boolean) && { optionInfo }),
    ...(input.options.some((choice) => typeof choice !== "string") && {
      optionDetails: input.options.map((choice) =>
        typeof choice === "string" ? null : choice.description,
      ),
    }),
  };
}
type Question = ReturnType<typeof presentQuestion>;
export type PendingQuestion = Question & { entryId: number };
export function questionDetails(question: Question) {
  const options = question.options.map((label, i) => {
    const description = question.optionDetails?.[i];
    const info = question.optionInfo?.[i];
    const suffix = info
      ? `（${[info.name, info.detail].filter(Boolean).join(" ")}）`
      : "";
    return (
      `${i + 1}. ${label}${suffix}` + (description ? " — " + description : "")
    );
  });
  const suggestion = question.recommendation;
  if (suggestion)
    options.push(
      "おすすめは「" +
        question.options[suggestion.index] +
        "」です。" +
        suggestion.reason,
    );
  return [...(question.context ? [question.context] : []), ...options].join(
    "\n",
  );
}

// A validated, read-only copy for history is not authority to answer.
export function recordedQuestion(
  message: Message,
  entryId: number,
): PendingQuestion | undefined {
  if (
    message.role !== "toolResult" ||
    message.toolName !== questionTool ||
    message.isError
  )
    return;
  const detail = questionInput.safeParse(message.details);
  if (detail.success) return { entryId, ...presentQuestion(detail.data) };
}

export function pendingQuestion(
  entries: readonly EntryRecord[],
  conversationId: ConversationId,
): PendingQuestion | undefined {
  for (const entry of entries) {
    if (ResetEntry.is(entry)) return;
    if (CompactionEntry.is(entry)) continue;
    for (const message of [...(entry.model ?? [])].reverse()) {
      if (
        message.role === "toolResult" &&
        entry.conversationId === conversationId
      )
        return recordedQuestion(message, entry.id);
      // Any subsequent input or model activity supersedes the card.
      if (
        message.role === "user" ||
        message.role === "assistant" ||
        message.role === "toolResult"
      )
        return;
    }
  }
}
