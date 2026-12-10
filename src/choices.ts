import { z } from "zod";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";

export const questionTool = "request_user_input";
const optionLabel = z.string().trim().min(1).max(200);
const option = z.union([
  optionLabel,
  z
    .object({
      label: optionLabel,
      description: z.string().trim().min(1).max(400),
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
  return {
    question: input.question,
    ...(input.context && { context: input.context }),
    options: input.options.map(labelOf),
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
    return i + 1 + ". " + label + (description ? " — " + description : "");
  });
  return [...(question.context ? [question.context] : []), ...options].join(
    "\n",
  );
}

export function pendingQuestion(
  entries: readonly EntryRecord[],
  conversationId: ConversationId,
): PendingQuestion | undefined {
  for (const entry of entries) {
    for (const message of [...(entry.model ?? [])].reverse()) {
      if (
        message.role === "toolResult" &&
        message.toolName === questionTool &&
        !message.isError &&
        entry.conversationId === conversationId
      ) {
        const detail = questionInput.safeParse(message.details);
        if (detail.success)
          return { entryId: entry.id, ...presentQuestion(detail.data) };
      }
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
