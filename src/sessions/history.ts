import type { View, HistoryPage, SearchResults } from "../api/contracts.js";
import { readPosts } from "../projects/timeline.js";
import { ProjectEvidenceDoc, projectRow } from "../projects/state.js";
import { WorkDoc, workView } from "../parallel/state.js";
import { autoModelId } from "../models/routing.js";
import { pendingQuestion } from "./choices.js";
import { proposedSetup } from "./setup.js";

import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, InboxDoc, UsageDoc } from "@earendil-works/pi-durable";
import type { Cursor } from "@earendil-works/pi-durable";
import { conversationView } from "./state.js";
import type { Conversation } from "./state.js";
import { AppError } from "../security.js";
import { conversationUsage, recordedUsage, type UsagePeriod } from "./usage.js";
import { mcpToolLabel, mcpToolName } from "../mcp/tools.js";
import {
  encodeCursor,
  transcriptCursor,
  transcriptEntries,
  reasoningText,
  isConversationMessage,
  messageText,
  recordedMessages,
  queuedInputs,
} from "./transcript.js";
import type { AgentService } from "../app.js";

export class SessionHistory {
  constructor(
    private readonly app: Pick<
      AgentService,
      | "assertHealthy"
      | "config"
      | "harness"
      | "mcp"
      | "options"
      | "redact"
      | "runs"
      | "sanitize"
      | "sessions"
      | "settings"
      | "team"
    >,
  ) {}

  async search(
    id: string,
    query: string,
    cursor?: string,
  ): Promise<SearchResults> {
    const pi = await this.app.sessions.pi(
      await this.app.sessions.conversation(id),
    );
    const page = await pi.entries(
      { order: "descending" },
      80,
      transcriptCursor(cursor),
      ctx,
    );
    const needle = query.toLocaleLowerCase();
    const matches = page.items.flatMap((entry) =>
      recordedMessages(entry).flatMap(({ message }) => {
        if (!isConversationMessage(message)) return [];
        const text = this.app.redact(messageText(message));
        const index = text.toLocaleLowerCase().indexOf(needle);
        if (index < 0) return [];
        return [
          {
            entryId: entry.id,
            role: message.role,
            text: `${index > 60 ? "…" : ""}${text.slice(Math.max(0, index - 60), index + query.length + 160)}${text.length > index + query.length + 160 ? "…" : ""}`,
          },
        ];
      }),
    );
    return { matches, cursor: encodeCursor(page.next) };
  }

  async export(id: string) {
    const conversation = await this.app.sessions.conversation(id),
      pi = await this.app.sessions.pi(conversation);
    const chunks: string[] = [];
    let size = 0,
      cursor: Cursor | undefined;
    const append = (value: string) => {
      size += Buffer.byteLength(value);
      if (size > this.app.config.limits.fileBytes)
        throw new AppError(413, "会話の保存上限を超えています");
      chunks.push(value);
    };
    append(`# ${this.app.redact(conversation.title)}\n\n`);
    for (let pageNumber = 0; pageNumber < 500; pageNumber++) {
      const page = await pi.entries({ order: "ascending" }, 80, cursor, ctx);
      for (const entry of page.items)
        for (const { index, message } of recordedMessages(entry)) {
          if (
            message.role !== "user" &&
            message.role !== "assistant" &&
            message.role !== "toolResult"
          )
            continue;
          const text = messageText(message);
          const images =
            typeof message.content === "string"
              ? []
              : message.content.flatMap((part, block) =>
                  part.type === "image"
                    ? [
                        `![添付画像](${this.app.config.server.origins[0]}/api/conversations/${id}/images?entry=${entry.id}&message=${index}&block=${block})`,
                      ]
                    : [],
                );
          if (!text && !images.length) continue;
          const heading =
            message.role === "toolResult"
              ? `ツールの出力（${this.app.redact(message.toolName)}）`
              : message.role === "user"
                ? "あなた"
                : isConversationMessage(message)
                  ? "アシスタント"
                  : "作業中のメモ";
          const body = this.app.redact(text);
          append(
            `## ${heading}\n\n${message.role === "toolResult" ? body.replace(/^/gm, "    ") : body}\n\n${images.join("\n")}\n\n`,
          );
        }
      if (!page.next) return Buffer.from(chunks.join(""));
      cursor = page.next;
    }
    throw new AppError(413, "会話の保存上限を超えています");
  }

  private toolLabels() {
    const labels = new Map<string, string>();
    for (const server of this.app.settings.snapshot().mcp)
      for (const tool of this.app.mcp.statuses.get(server.id)?.tools ?? [])
        labels.set(
          mcpToolName(server.id, tool.name),
          mcpToolLabel(server, tool.name),
        );
    return labels;
  }

  async usageStatistics(
    target: { id: string } | UsagePeriod,
    context: Context,
  ) {
    const harness = this.app.harness;
    const sessions =
      "id" in target
        ? [await this.app.sessions.conversation(target.id)]
        : await this.app.sessions.visibleRecords();
    const result = await recordedUsage(
      harness,
      sessions.map((session) => session.piId),
      context,
      this.toolLabels(),
      "id" in target ? undefined : target,
    );
    this.app.assertHealthy();
    if (this.app.harness !== harness)
      throw new AppError(503, "セッションが更新されました。再試行してください");
    return result;
  }

  private async readTranscript(
    conversation: Conversation,
    cursor?: string,
    mode: "internal" | "desktop" | "stream" = "internal",
  ) {
    const pi = await this.app.sessions.pi(conversation);
    const start = transcriptCursor(cursor);
    const labels = this.toolLabels();
    // Pi records include invisible bookkeeping and individual tool calls. Give
    // readers a deeper window, without resending it on every streaming update.
    let size = mode === "stream" ? 40 : 160;
    let entries = await pi.entries({ order: "descending" }, size, start, ctx);
    let transcript = transcriptEntries(
      conversation.id,
      entries.items,
      this.app,
      labels,
      mode !== "internal",
    );
    // Leave room for the rest of the 16 MiB desktop response. Keep messages
    // intact and use Pi's own cursor when a page needs fewer entries.
    while (
      size > 1 &&
      Buffer.byteLength(JSON.stringify(transcript)) > 8 * 1024 * 1024
    ) {
      size = Math.max(1, Math.floor(entries.items.length / 2));
      entries = await pi.entries({ order: "descending" }, size, start, ctx);
      transcript = transcriptEntries(
        conversation.id,
        entries.items,
        this.app,
        labels,
        mode !== "internal",
      );
    }
    // A deeper display window must not revive a setup or question card
    // outside the admission window.
    const recent = entries.items.slice(0, 40);
    return {
      transcript,
      cursor: encodeCursor(entries.next),
      setup:
        cursor === undefined && conversation.status === "idle"
          ? proposedSetup(recent, conversation.piId, this.app.settings.revision)
          : undefined,
      question:
        cursor === undefined && conversation.status === "idle"
          ? this.app.sanitize(pendingQuestion(recent, conversation.piId))
          : undefined,
    };
  }

  async page(
    id: string,
    cursor: string,
    mode: "internal" | "desktop" = "internal",
  ): Promise<HistoryPage> {
    const { transcript, cursor: next } = await this.readTranscript(
      await this.app.sessions.conversation(id),
      cursor,
      mode,
    );
    return { transcript, cursor: next };
  }

  async view(
    id: string,
    mode: "internal" | "desktop" | "stream" = "internal",
  ): Promise<View> {
    const conversation = await this.app.sessions.conversation(id);
    const page = await this.readTranscript(conversation, undefined, mode);
    const progress = await this.progress(conversation.piId);
    const inbox = await this.app.harness.snapshot(
      InboxDoc,
      conversation.piId,
      ctx,
    );
    const work =
      (await this.app.harness.snapshot(WorkDoc, conversation.piId, ctx))
        ?.items ?? [];
    const project = await this.app.team.find(conversation);
    return {
      conversation: conversationView(conversation),
      ...(project
        ? {
            project: {
              ...projectRow(conversation, project),
              brief: project.brief,
              currentInstruction:
                project.revision > 1 ? project.instruction : undefined,
            },
            timeline: await readPosts(
              this.app.harness,
              conversation.piId,
              project.lastPost?.id ?? 0,
            ),
          }
        : {}),
      work: work.map(workView),
      ...page,
      usage: conversationUsage(
        await this.app.harness.snapshot(UsageDoc, conversation.piId, ctx),
        work,
        project
          ? (
              await this.app.harness.snapshot(
                ProjectEvidenceDoc,
                conversation.piId,
                ctx,
              )
            )?.usage
          : undefined,
      ),
      modelConfigured:
        conversation.modelConfigId === autoModelId
          ? this.app.settings.autoModelAvailable()
          : !!this.app.options.provider ||
            this.app.settings.modelAvailable(conversation.modelConfigId),
      pendingInputs: queuedInputs(inbox).map((item) =>
        this.app.redact(messageText(item)).slice(0, 2000),
      ),
      command: this.app.runs.get(id)?.command?.snapshot(),
      progress,
    };
  }

  async progress(piId: Conversation["piId"]): Promise<View["progress"]> {
    const live = await this.app.harness.snapshot(LiveDoc, piId, ctx);
    const generatingParts = live?.generation?.message?.content ?? [];
    const preparing = generatingParts.findLast(
      (part) => part.type === "toolCall",
    );
    const text = this.app
      .redact(
        generatingParts
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join(""),
      )
      .slice(-16000);
    return {
      generating: !!live?.generation,
      compacting: !!live?.compactions?.length,
      reasoning: this.app.redact(reasoningText(generatingParts)).slice(-16000),
      // Keep public narration visible while the model prepares a call. Never
      // treat narration as a final answer or read the unfinished arguments.
      partial: preparing ? "" : text,
      ...(preparing && text ? { note: text } : {}),
      // Arguments may still be incomplete. A planned call is not an execution.
      tools:
        preparing?.name && preparing.id
          ? [
              {
                callId: preparing.id,
                name: preparing.name,
                status: "preparing",
                output: "",
              },
            ]
          : (live?.tools?.map((tool) => ({
              callId: tool.callId,
              name: tool.name,
              status: tool.status,
              output: this.app.redact(tool.output ?? "").slice(-2000),
            })) ?? []),
    };
  }
}
