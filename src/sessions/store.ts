import { pendingQuestion, type Choice } from "./choices.js";
import { ProjectDoc } from "../projects/state.js";
import { autoModelId } from "../models/routing.js";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
  Conversation as PiConversation,
  Cursor,
  EntryId,
} from "@earendil-works/pi-durable";
import {
  ConversationsDoc,
  conversationView,
  promoteRecentModel,
  ReceiptDoc,
} from "./state.js";
import type { Conversation, ModelSelection } from "./state.js";
import { AppError, hash } from "../security.js";
import { skillVersions, type SkillVersions } from "../skills/loader.js";
import { recordedMessages } from "./transcript.js";
import type { AgentService } from "../app.js";

export class SessionStore {
  constructor(
    private readonly app: Pick<
      AgentService,
      | "assertHealthy"
      | "catalog"
      | "exclusive"
      | "harness"
      | "notify"
      | "runs"
      | "settings"
    >,
  ) {}

  async records() {
    this.app.assertHealthy();
    return (await this.app.harness.snapshot(ConversationsDoc, ctx))!
      .conversations;
  }

  async visibleRecords() {
    return (await this.records()).filter((c) => !c.deletedAt);
  }

  async list(): Promise<Conversation[]> {
    return structuredClone(await this.visibleRecords());
  }

  async summaries() {
    return (await this.visibleRecords()).map(conversationView);
  }

  async visibleSessionIds() {
    return new Set((await this.visibleRecords()).map((c) => c.id));
  }

  async conversation(id: string): Promise<Conversation> {
    const value = (await this.records()).find((item) => item.id === id);
    if (!value || value.deletedAt)
      throw new AppError(404, "セッションがありません");
    return structuredClone(value);
  }

  async answer(conversation: Conversation, choice: Choice) {
    if (this.app.runs.has(conversation.id) || conversation.status !== "idle")
      throw new AppError(409, "この質問には回答できません");
    const pi = await this.pi(conversation);
    const page = await pi.entries({ order: "descending" }, 40, undefined, ctx);
    const question = pendingQuestion(page.items, conversation.piId);
    const typed = "answer" in choice;
    const option = typed ? choice.answer : question?.options[choice.option];
    if (
      !question ||
      question.entryId !== choice.entryId ||
      option === undefined
    )
      throw new AppError(409, "この質問には回答できません");
    return typed ? `回答：${option}` : `選択：${option}`;
  }

  async pi(conversation: Conversation): Promise<PiConversation> {
    const pi = await this.app.harness.conversation(conversation.piId, ctx);
    if (!pi) throw new AppError(503, "保存されたセッションがありません");
    return pi;
  }

  async receipt(requestId: string, digest: string) {
    const previous = await this.app.harness.snapshot(
      ReceiptDoc,
      requestId,
      ctx,
    );
    if (previous && previous.hash !== digest)
      throw new AppError(409, "requestId の内容が一致しません");
    return previous?.id;
  }

  async create(
    requestId: string,
    title: string,
    modelId?: string,
    model?: string,
    managedProject = false,
    effort?: ModelThinkingLevel,
  ): Promise<{ id: string }> {
    return this.app.exclusive(async () => {
      this.app.assertHealthy();
      const digest = hash({
        title,
        ...(managedProject ? { managedProject: true } : {}),
        ...(modelId ? { modelId } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
      const previous = await this.receipt(requestId, digest);
      if (previous) {
        if ((await this.records()).find((c) => c.id === previous)?.deletedAt)
          throw new AppError(410, "セッションは削除されています");
        return { id: previous };
      }
      const result = await this.app.harness.commit(async (tx) => {
        const state = await tx.doc(ConversationsDoc);
        const settings = this.app.settings.snapshot();
        const connectionId = modelId ?? settings.models[0]?.id;
        const selectedModel = connectionId
          ? this.app.catalog.configuredModel(connectionId, model, effort)
          : this.app.catalog.selectedModel(undefined, model, effort);
        if (state.conversations.filter((c) => !c.deletedAt).length >= 1000)
          throw new AppError(413, "保存上限に達しました");
        const pi = await tx.createConversation({
            ownership: { kind: "ownerless" },
          }),
          id = randomUUID();
        if (managedProject)
          (await tx.doc(ProjectDoc, pi.id)).updatedAt = Date.now();
        state.conversations.push({
          ...(managedProject ? { managedProject: true } : {}),
          id,
          piId: pi.id,
          title,
          status: "idle",
          detail: "",
          updatedAt: Date.now(),
          workspaceCreated: false,
          ...(connectionId ? { modelConfigId: connectionId } : {}),
          ...((model || effort) && selectedModel && connectionId !== autoModelId
            ? { model: selectedModel }
            : {}),
          ...(effort ? { effort } : {}),
          requests: 0,
          deadlineAt: null,
        });
        await tx.doc(ReceiptDoc, requestId, { hash: digest, id });
        return { id };
      }, ctx);
      this.app.notify(result.id);
      return result;
    });
  }

  async rename(id: string, title: string): Promise<Conversation> {
    return this.update(id, { title });
  }

  async update(
    id: string,
    change: { title?: string; pinned?: boolean; archived?: boolean },
  ): Promise<Conversation> {
    return this.app.exclusive(async () => {
      this.app.assertHealthy();
      const current = await this.conversation(id);
      if (
        change.archived &&
        (current.status === "running" || current.status === "stopping")
      )
        throw new AppError(409, "停止してからアーカイブしてください");
      await this.app.harness.commit(async (tx) => {
        const record = (await tx.doc(ConversationsDoc)).conversations.find(
          (item) => item.id === id,
        )!;
        if (change.title !== undefined) record.title = change.title;
        if (change.pinned !== undefined) record.pinned = change.pinned;
        if (change.archived !== undefined) record.archived = change.archived;
      }, ctx);
      this.app.notify(id);
      return this.conversation(id);
    });
  }

  async branch(
    id: string,
    requestId: string,
    entryId: number,
    mode: "fork" | "edit" | "regenerate",
  ) {
    return this.app.exclusive(async () => {
      this.app.assertHealthy();
      const parent = await this.conversation(id);
      if (parent.status === "running" || parent.status === "stopping")
        throw new AppError(409, "応答を停止してから分岐してください");
      const digest = hash({ id, entryId, mode });
      const previous = await this.receipt(requestId, digest);
      if (previous) {
        await this.conversation(previous);
        return { id: previous };
      }
      const pi = await this.pi(parent);
      const target = (
        await pi.entries(
          { minEntryId: entryId as EntryId, maxEntryId: entryId as EntryId },
          1,
          undefined,
          ctx,
        )
      ).items[0];
      if (
        !target ||
        !recordedMessages(target).some(
          ({ message }) =>
            message.role === "user" ||
            (message.role === "assistant" &&
              message.content.some((part) => part.type === "text") &&
              !message.content.some((part) => part.type === "toolCall")),
        )
      )
        throw new AppError(400, "分岐できるメッセージを選んでください");
      let anchor: EntryId | undefined = target.id;
      let branchSkills: SkillVersions | undefined;
      if (mode === "edit") {
        if (!target.model?.some((message) => message.role === "user"))
          throw new AppError(400, "利用者のメッセージを選んでください");
        const prior = (
          await pi.entries(
            { maxEntryId: (entryId - 1) as EntryId, order: "descending" },
            1,
            undefined,
            ctx,
          )
        ).items[0];
        anchor = prior?.id;
      }
      if (mode === "regenerate") {
        if (!target.model?.some((message) => message.role === "assistant"))
          throw new AppError(400, "回答を選んでください");
        let cursor: Cursor | undefined;
        let found = false;
        for (let count = 0; count < 25 && !found; count++) {
          const page = await pi.entries(
            { maxEntryId: (entryId - 1) as EntryId, order: "descending" },
            40,
            cursor,
            ctx,
          );
          const input = page.items.find((entry) =>
            entry.model?.some((message) => message.role === "user"),
          );
          if (input) {
            if (
              input.data &&
              (input.kind === "agent.user-input" ||
                input.kind === "agent.resume")
            )
              branchSkills = skillVersions.parse(input.data);
            anchor = input.id;
            found = true;
          }
          if (!page.next) break;
          cursor = page.next;
        }
        if (!found) throw new AppError(400, "元の入力を特定できません");
      }
      const result = await this.app.harness.commit(async (tx) => {
        const state = await tx.doc(ConversationsDoc);
        if (
          state.conversations.filter((item) => !item.deletedAt).length >= 1000
        )
          throw new AppError(413, "保存上限に達しました");
        const fork =
          anchor === undefined
            ? await tx.createConversation({ ownership: { kind: "ownerless" } })
            : await tx.forkConversation(parent.piId, anchor, {
                ownership: { kind: "ownerless" },
              });
        const branchId = randomUUID();
        state.conversations.push({
          id: branchId,
          piId: fork.id,
          title: `${parent.title.slice(0, 185)} · 分岐`,
          parentId: id,
          branchSource: { entryId, mode },
          ...(anchor === undefined ? {} : { forkEntry: anchor }),
          status: "idle",
          detail: "",
          updatedAt: Date.now(),
          workspaceCreated: false,
          ...(parent.modelConfigId
            ? { modelConfigId: parent.modelConfigId }
            : {}),
          ...(parent.model ? { model: parent.model } : {}),
          ...(parent.effort ? { effort: parent.effort } : {}),
          ...(mode === "regenerate" &&
          parent.autoResolvedModel &&
          target?.model?.some(
            (message) =>
              message.role === "assistant" &&
              message.model === parent.autoResolvedModel?.model,
          )
            ? { autoResolvedModel: parent.autoResolvedModel }
            : {}),
          ...(branchSkills ? { skills: branchSkills } : {}),
          requests: 0,
          deadlineAt: null,
        });
        await tx.doc(ReceiptDoc, requestId, { id: branchId, hash: digest });
        return { id: branchId };
      }, ctx);
      this.app.notify(result.id);
      return result;
    });
  }

  async rememberModel(selection: ModelSelection) {
    return this.app.exclusive(async () => {
      this.app.assertHealthy();
      this.app.catalog.configuredModel(
        selection.modelId,
        selection.model,
        selection.effort,
      );
      const recentModels = await this.app.harness.commit(async (tx) => {
        const state = await tx.doc(ConversationsDoc);
        return promoteRecentModel(state, selection);
      }, ctx);
      return { recentModels };
    });
  }

  async selectModel(
    id: string,
    modelId: string,
    model?: string,
    effort?: ModelThinkingLevel,
  ) {
    return this.app.exclusive(async () => {
      this.app.assertHealthy();
      const conversation = await this.conversation(id);
      if (
        conversation.status === "running" ||
        conversation.status === "stopping"
      )
        throw new AppError(409, "応答が終わってからモデルを変更してください");
      const selectedModel = this.app.catalog.configuredModel(
        modelId,
        model,
        effort,
      );
      const recentModels = await this.app.harness.commit(async (tx) => {
        const state = await tx.doc(ConversationsDoc);
        const record = state.conversations.find((c) => c.id === id)!;
        if (record.interruption === "model") delete record.interruption;
        record.modelConfigId = modelId;
        if (modelId === autoModelId) delete record.model;
        else if (selectedModel) record.model = selectedModel;
        if (effort) record.effort = effort;
        else delete record.effort;
        if (conversation.modelConfigId !== modelId)
          delete record.autoResolvedModel;
        record.updatedAt = Date.now();
        return selectedModel
          ? promoteRecentModel(state, {
              modelId,
              model: selectedModel,
              ...(effort ? { effort } : {}),
            })
          : undefined;
      }, ctx);
      this.app.notify(id);
      return {
        conversation: conversationView(await this.conversation(id)),
        recentModels,
      };
    });
  }

  async piConversation(id: string): Promise<PiConversation> {
    return this.pi(await this.conversation(id));
  }
}
