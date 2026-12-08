import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type {
  Conversation,
  EntryId,
  EntryRecord,
} from "@earendil-works/pi-durable";
import { z } from "zod";
import { AppError } from "./security.js";
import { messageText } from "./transcript.js";

const id = z.number().int().positive();
export const sourceCitation = z
  .object({
    entryId: id,
    quote: z.string().trim().min(1).max(320),
  })
  .strict();
export const sourceQuery = z
  .object({
    before: id.optional(),
    entryId: id.optional(),
    offset: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine(
    (q) =>
      q.entryId !== undefined ? q.before === undefined : q.offset === undefined,
    "Specify before for listing or entryId for reading",
  );
export type ProjectSource = { entryId: number; tool: string; output: string };
const excerptSize = 2200;

function primaryRecords(
  entries: readonly EntryRecord[],
  redact: (s: string) => string,
) {
  return entries.flatMap((entry) =>
    (entry.model ?? []).flatMap((m): ProjectSource[] => {
      if (m.role === "user") {
        if (entry.kind === "agent.project-followup") return [];
      } else if (
        m.role !== "toolResult" ||
        m.isError ||
        [
          "project_report",
          "project_team",
          "project_status",
          "project_sources",
        ].includes(m.toolName)
      )
        return [];
      return [
        {
          entryId: entry.id,
          tool: m.role === "user" ? "user input" : m.toolName,
          output: redact(messageText(m)),
        },
      ];
    }),
  );
}

async function readEntry(
  pi: Conversation,
  entryId: number,
  redact: (s: string) => string,
) {
  const id = entryId as EntryId;
  const page = await pi.entries(
    { minEntryId: id, maxEntryId: id },
    1,
    undefined,
    ctx,
  );
  const records = primaryRecords(page.items, redact);
  if (!records.length)
    throw new AppError(400, `履歴 #${entryId} に照合できる記録がありません`);
  return records;
}

export async function browseProjectSources(
  pi: Conversation,
  query: z.infer<typeof sourceQuery>,
  redact: (s: string) => string,
) {
  if (query.entryId !== undefined) {
    const records = await readEntry(pi, query.entryId, redact);
    const offset = query.offset ?? 0;
    return {
      records: records.map(({ output, ...source }) => ({
        ...source,
        output: output.slice(offset, offset + excerptSize),
        ...(output.length > offset + excerptSize
          ? { nextOffset: offset + excerptSize }
          : {}),
      })),
    };
  }
  const page = await pi.entries(
    {
      order: "descending",
      ...(query.before ? { maxEntryId: (query.before - 1) as EntryId } : {}),
    },
    12,
    undefined,
    ctx,
  );
  return {
    records: primaryRecords(page.items, redact).map((r) => ({
      ...r,
      output: r.output.slice(0, 320),
    })),
    before: page.next ? page.items.at(-1)!.id : null,
  };
}

export async function projectReviewSources(
  pi: Conversation,
  citations: z.infer<typeof sourceCitation>[],
  redact: (s: string) => string,
) {
  const records: ProjectSource[] = [];
  for (const { entryId, quote } of citations) {
    const source = (await readEntry(pi, entryId, redact)).find((r) =>
      r.output.includes(quote),
    );
    if (!source)
      throw new AppError(400, `履歴 #${entryId} に指定の引用がありません`);
    const start = Math.max(
      0,
      source.output.indexOf(quote) -
        Math.floor((excerptSize - quote.length) / 2),
    );
    records.push({
      ...source,
      output: source.output.slice(start, start + excerptSize),
    });
  }
  const recent = await pi.entries({ order: "descending" }, 50, undefined, ctx);
  const cited = new Set(records.map((r) => r.entryId));
  for (const r of primaryRecords(recent.items, redact)) {
    if (records.length === 10) break;
    if (!cited.has(r.entryId))
      records.push({ ...r, output: r.output.slice(0, excerptSize) });
  }
  return records;
}
