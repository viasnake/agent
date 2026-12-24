import { setImmediate } from "node:timers/promises";
import { copyJson } from "@earendil-works/chord/json";
import { ProjectEvidenceDoc } from "../projects/state.js";
import { assignmentUsage, WorkDoc, type Work } from "../parallel/state.js";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
  BACKGROUND_CONTEXT as ctx,
  type Context,
} from "@earendil-works/chord/context";
import {
  AssistantEntry,
  defineDoc,
  recordUsage,
  type Tx,
  type CompactionResult,
  type TaskId,
  type TaskOutcome,
  ToolResultEntry,
  type ConversationId,
  type Cursor,
  type Harness,
  type UsageState,
} from "@earendil-works/pi-durable";
import { AppError } from "../security.js";

export type DelegatedUsage = {
  time: number;
  model: string;
  tokens: UsageState["models"][string];
  error: boolean;
  durationMs?: number;
  inUsageDoc?: true;
};

// These calls run outside Pi's generation task. Commit their cumulative
// charge and the dated record used by diagnostics in the same transaction.
export async function recordDelegatedUsage(
  tx: Tx,
  id: ConversationId,
  message: AssistantMessage,
): Promise<DelegatedUsage> {
  const model = `${message.provider}/${message.model}`;
  await recordUsage(tx, id, "models", model, message.usage);
  return {
    model,
    time: message.timestamp,
    tokens: copyJson(message.usage, {
      omitUndefinedProperties: true,
    }) as DelegatedUsage["tokens"],
    error: message.stopReason !== "stop",
    ...(message.durationMs !== undefined && { durationMs: message.durationMs }),
    inUsageDoc: true,
  };
}

export type UsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number | null;
};
export type ConversationUsage = {
  total: UsageTotals;
  models: (UsageTotals & { name: string })[];
  tools: (UsageTotals & { name: string })[];
};
export type ActivityRow = UsageTotals & {
  name: string;
  calls: number;
  errors: number;
  averageDurationMs?: number;
  lastErrorAt?: number;
  label?: string;
};
export type DailyUsage = {
  date: string;
  modelCalls: number;
  toolCalls: number;
  toolErrors: number;
  totalTokens: number;
};
export type RecordedUsage = {
  models: ActivityRow[];
  tools: ActivityRow[];
  total: UsageTotals;
  days: DailyUsage[];
};
export type UsagePeriod = { from: string; to: string; timezone: string };

function emptyTotals(): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };
}

function usageTotals(usage: Usage): UsageTotals {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    // Pi's cumulative zero does not distinguish free usage from missing prices.
    // Its totalFromProvider flag is not maintained when subsequent calls are added.
    cost:
      usage.totalTokens > 0 && usage.cost.total === 0 ? null : usage.cost.total,
  };
}

// Pi adds summaries to UsageDoc, but summary entries omit the model and usage.
// The provider returns before Pi commits its charge. Only the latest call can
// be pending because this app disables background summaries and retries.
type SummaryCall = {
  taskId: TaskId<CompactionResult>;
  model: string;
  time: number;
  totals: UsageTotals;
  durationMs?: number;
  error?: boolean;
};
const SummaryUsage = defineDoc<{ calls: SummaryCall[] }>({
  kind: "agent.summary-usage",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ calls: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

// Skip cancelled, unfinished and uncharged tasks (e.g. a restart limit).
function summaryError(outcome?: TaskOutcome<unknown>): boolean | undefined {
  if (outcome?.status === "completed") {
    const { result } = outcome;
    if (result && typeof result === "object" && "entryId" in result)
      return false;
  }
  if (outcome?.status === "failed") {
    const { detail } = outcome.error;
    if (
      detail &&
      typeof detail === "object" &&
      "reason" in detail &&
      detail.reason === "model_error"
    )
      return true;
  }
}

export function compactionRecorder(
  harness: Harness,
  id: ConversationId,
  taskId: TaskId<CompactionResult>,
) {
  return async (message: AssistantMessage) => {
    const call: SummaryCall = {
      taskId,
      model: `${message.provider}/${message.model}`,
      time: message.timestamp,
      totals: usageTotals(message.usage),
      ...(message.durationMs !== undefined && {
        durationMs: message.durationMs,
      }),
    };
    await harness.commit(async (tx) => {
      const task = await tx.task(taskId);
      if (task?.state.status !== "running" || task.abortRequested) return;
      const { calls } = await tx.doc(SummaryUsage, id);
      const previous = calls.at(-1);
      if (previous) {
        const error = summaryError(
          (await tx.task(previous.taskId))?.state.outcome,
        );
        if (error === undefined) calls.pop();
        else previous.error = error;
      }
      calls.push(call);
    }, ctx);
  };
}

function addTotals(total: UsageTotals, row: UsageTotals): void {
  total.input += row.input;
  total.output += row.output;
  total.cacheRead += row.cacheRead;
  total.cacheWrite += row.cacheWrite;
  total.totalTokens += row.totalTokens;
  total.cost =
    total.cost === null || row.cost === null ? null : total.cost + row.cost;
}

// Pi owns cumulative accounting, including compaction and fork isolation.
export function conversationUsage(
  state: Readonly<UsageState> | undefined,
  work: readonly Work[] = [],
  team: readonly DelegatedUsage[] = [],
): ConversationUsage {
  const rows = (bucket: UsageState["models"]) =>
    Object.entries(bucket).map(([name, usage]) => ({
      name,
      ...usageTotals(usage),
    }));
  const models = rows(state?.models ?? {});
  // Only add dated calls that are absent from Pi's cumulative counters.
  for (const a of [...assignmentUsage(work), ...team]) {
    if (a.inUsageDoc) continue;
    const row = models.find((m) => m.name === a.model);
    if (row) addTotals(row, usageTotals(a.tokens));
    else models.push({ name: a.model, ...usageTotals(a.tokens) });
  }
  const tools = rows(state?.tools ?? {});
  const total = emptyTotals();
  for (const row of [...models, ...tools]) addTotals(total, row);
  return { total, models, tools };
}

export async function recordedUsage(
  harness: Harness,
  conversations: readonly ConversationId[],
  context: Context,
  labels: ReadonlyMap<string, string>,
  period?: UsagePeriod,
): Promise<RecordedUsage> {
  let dateOf: Intl.DateTimeFormat | undefined;
  if (period) {
    if (period.from > period.to)
      throw new AppError(400, "開始日は終了日以前にしてください");
    try {
      dateOf = new Intl.DateTimeFormat("sv-SE", {
        timeZone: period.timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
    } catch {
      throw new AppError(400, "タイムゾーンが不正です");
    }
  }
  const models = new Map<string, ActivityRow>();
  const tools = new Map<string, ActivityRow>();
  const days = new Map<string, DailyUsage>();
  const timedCalls = new Map<ActivityRow, number>();
  function record(
    model: boolean,
    name: string,
    timestamp: number,
    error: boolean,
    usage?: UsageTotals,
    label?: string,
    durationMs?: number,
  ) {
    let day: DailyUsage | undefined;
    const dated =
      Number.isFinite(timestamp) &&
      Number.isFinite(new Date(timestamp).getTime());
    if (period && dateOf) {
      if (!dated) return;
      const date = dateOf.format(timestamp);
      if (date < period.from || date > period.to) return;
      day = days.get(date) ?? {
        date,
        modelCalls: 0,
        toolCalls: 0,
        toolErrors: 0,
        totalTokens: 0,
      };
      days.set(date, day);
    }
    const bucket = model ? models : tools;
    const row: ActivityRow = bucket.get(name) ?? {
      name,
      calls: 0,
      errors: 0,
      ...emptyTotals(),
    };
    if (label && !row.label) row.label = label;
    row.calls++;
    if (error) {
      row.errors++;
      if (dated)
        row.lastErrorAt = Math.max(row.lastErrorAt ?? timestamp, timestamp);
    }
    if (
      durationMs !== undefined &&
      Number.isFinite(durationMs) &&
      durationMs >= 0
    ) {
      const count = (timedCalls.get(row) ?? 0) + 1;
      timedCalls.set(row, count);
      const mean = row.averageDurationMs ?? 0;
      row.averageDurationMs = mean + (durationMs - mean) / count;
    }
    if (usage) addTotals(row, usage);
    bucket.set(name, row);
    if (day) {
      if (model) day.modelCalls++;
      else {
        day.toolCalls++;
        if (error) day.toolErrors++;
      }
      day.totalTokens += usage?.totalTokens ?? 0;
    }
  }
  let pages = 0;
  for (const id of conversations) {
    context.abortSignal?.throwIfAborted();
    for (const a of [
      ...assignmentUsage(
        (await harness.snapshot(WorkDoc, id, context))?.items ?? [],
      ),
      ...((await harness.snapshot(ProjectEvidenceDoc, id, context))?.usage ??
        []),
    ])
      record(
        true,
        a.model,
        a.time,
        a.error,
        usageTotals(a.tokens),
        undefined,
        a.durationMs,
      );
    const summaries = await harness.snapshot(SummaryUsage, id, context);
    for (const call of summaries?.calls ?? []) {
      const error =
        call.error ??
        summaryError(
          (await harness.getTask(call.taskId, context))?.state.outcome,
        );
      if (error === undefined) continue;
      record(
        true,
        call.model,
        call.time,
        error,
        call.totals,
        undefined,
        call.durationMs,
      );
    }
    const pi = await harness.conversation(id, context);
    if (!pi) throw new AppError(503, "保存されたセッションがありません");
    let cursor: Cursor | undefined;
    // A fork's own entries come after its ancestor's entries, even after compaction.
    scan: do {
      // SQLite reads can settle without letting disconnects or deadlines fire.
      if (context.abortSignal && ++pages % 8 === 0) await setImmediate();
      context.abortSignal?.throwIfAborted();
      const page = await pi.entries(
        { order: "descending" },
        20,
        cursor,
        context,
      );
      for (const entry of page.items) {
        if (entry.conversationId !== id) break scan;
        const message = entry.model?.[0];
        if (message?.role !== "assistant" && message?.role !== "toolResult")
          continue;
        const model = message.role === "assistant";
        if (!(model ? AssistantEntry.is(entry) : ToolResultEntry.is(entry)))
          continue;
        const name = model
          ? `${message.provider}/${message.model}`
          : message.toolName;
        const error = model
          ? message.stopReason === "error" || message.stopReason === "aborted"
          : message.isError;
        let label: string | undefined;
        if (!model && name.startsWith("mcp_")) {
          const d = message.details;
          const saved =
            d &&
            typeof d === "object" &&
            "agentMcpToolLabel" in d &&
            d.agentMcpToolLabel;
          label = typeof saved === "string" ? saved : labels.get(name);
        }
        record(
          model,
          name,
          message.timestamp,
          error,
          message.usage && usageTotals(message.usage),
          label,
          message.durationMs,
        );
      }
      cursor = page.next;
    } while (cursor);
  }
  context.abortSignal?.throwIfAborted();
  const total = emptyTotals();
  for (const row of models.values()) addTotals(total, row);
  for (const row of tools.values()) addTotals(total, row);
  const sorted = (rows: Map<string, ActivityRow>) =>
    [...rows.values()].sort(
      (a, b) => b.calls - a.calls || a.name.localeCompare(b.name),
    );
  return {
    models: sorted(models),
    tools: sorted(tools),
    total,
    days: [...days.values()].sort((a, b) => b.date.localeCompare(a.date)),
  };
}
