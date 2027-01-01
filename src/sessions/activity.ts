import { stripVTControlCharacters } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Conversation, EntryId } from "@earendil-works/pi-durable";
import { z } from "zod";
import { AppError } from "../security.js";
import { messageText, recordedMessages } from "./transcript.js";

// Only workspace operations have a desktop inspector. In particular, do not
// turn this into an arbitrary history, MCP, settings or memory reader.
const inspectable = new Set([
  "bash",
  "bash_start",
  "bash_status",
  "bash_stop",
  "read",
  "edit",
  "write",
]);
export function hasActivityDetail(name: string) {
  return inspectable.has(name);
}

const decimal = z.string().regex(/^\d{1,16}$/);
const entryId = decimal.pipe(z.coerce.number<string>().int().positive());
export const activityQuery = z
  .object({
    entry: entryId,
    call: decimal.pipe(z.coerce.number<string>().int().nonnegative()),
    result: entryId.optional(),
  })
  .strict();

// Apply configured masks to whole records before clipping. Do not process the
// result as a terminal, Markdown, HTML, or a link. Keep invisible controls visible.
function display(text: string, redact: (value: string) => string) {
  const clean = redact(
    stripVTControlCharacters(redact(text)).replaceAll("\r\n", "\n"),
  )
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[REDACTED]",
    )
    .replace(
      /(?:\b(?:bearer|basic)\s+|(?:api[-_]?key|access[-_]?key(?:[-_]?id)?|password|passwd|secret|token|authorization|cookie)["']?\s*[:=]\s*|--(?:password|token|api-key|secret|auth|access-token)\s+|(?:-u|--user)\s+[^\s:]+:|[a-z][a-z0-9+.-]{0,15}:\/\/[^\s/]+@)[^\r\n]*/gi,
      "[REDACTED]",
    )
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}/g, "[REDACTED]")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) =>
      c === "\n"
        ? c
        : c === "\t"
          ? "\\t"
          : `\\u{${c.codePointAt(0)!.toString(16)}}`,
    );
  // Retain both invocation context and the final diagnostic on long records.
  const limit = 64_000;
  return (
    clean.length <= limit
      ? clean
      : `${clean.slice(0, limit / 2)}\n…（中略）…\n${clean.slice(-limit / 2)}`
  ).toWellFormed();
}

export async function activityDetail(
  pi: Conversation,
  query: z.infer<typeof activityQuery>,
  redact: (value: string) => string,
) {
  const missing = () => new AppError(404, "この操作の詳細が見つかりません。");
  const read = async (number: number) => {
    const id = number as EntryId;
    // Pi enforces fork cutoffs. Never read the workspace or replay a tool.
    const { items } = await pi.entries(
      { minEntryId: id, maxEntryId: id },
      1,
      undefined,
      ctx,
    );
    if (items[0]?.id !== id) throw missing();
    return recordedMessages(items[0]);
  };
  const calls = (await read(query.entry)).flatMap(({ message }) =>
    message.role === "assistant"
      ? message.content.filter((part) => part.type === "toolCall")
      : [],
  );
  const call = calls[query.call];
  if (!call || !hasActivityDetail(call.name)) throw missing();
  const command =
    (call.name === "bash" || call.name === "bash_start") &&
    typeof call.arguments.command === "string"
      ? display(call.arguments.command, redact)
      : undefined;
  const detail = { ...query, command };
  if (query.result === undefined) return detail;
  if (query.result < query.entry) throw missing();
  for (const { message } of await read(query.result)) {
    if (
      message.role !== "toolResult" ||
      message.toolCallId !== call.id ||
      message.toolName !== call.name
    )
      continue;
    const text = messageText(message);
    const output = call.name.startsWith("bash_")
      ? text.replace(/^Command ID: [\da-f-]+\n/i, "")
      : text;
    return {
      ...detail,
      output: display(output, redact),
      durationMs: message.durationMs,
    };
  }
  throw missing();
}
