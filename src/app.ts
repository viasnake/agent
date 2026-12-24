import type { PublicSettings } from "./api/contracts.js";
import { appendPost } from "./projects/timeline.js";
import { ProjectTeam } from "./projects/team.js";
import { projectTools } from "./projects/tools.js";
import { ProjectDoc } from "./projects/state.js";
import { WorkAnchor } from "./parallel/anchor.js";
import { workTools } from "./parallel/tools.js";
import { matchAutoRule } from "./models/routing.js";
import { questionTool } from "./sessions/choices.js";
import { join } from "node:path";
import { stat } from "node:fs/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { Provider, OAuthAuth } from "@earendil-works/pi-ai";
import { Harness, createRegistry, LiveDoc } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  Storage,
  Registry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Config } from "./config/config.js";
import { ModelAuth } from "./models/auth.js";
import { SettingsStore } from "./config/settings.js";
import type { ModelConfig } from "./config/settings.js";
import { RemoteMcp } from "./mcp/remote.js";
import type { RemoteOptions } from "./mcp/remote.js";
import { ConversationsDoc } from "./sessions/state.js";
import { AppError } from "./security.js";
import { WorkerCleanupError, WorkerClient } from "./execution/client.js";
import type { Runner } from "./execution/protocol.js";
import type { TerminalIO } from "./execution/terminal.js";
import { agentTools } from "./execution/tools.js";
import {
  conversationDatabase,
  requestDeletion,
  finishDeletion,
} from "./sessions/deletion.js";
import { SessionMemory } from "./memory/store.js";
import { memoryTools } from "./memory/tools.js";
import { SkillsLoader } from "./skills/loader.js";
import { SessionStore } from "./sessions/store.js";
import { SessionAdmission } from "./sessions/admission.js";
import { RunLifecycle } from "./sessions/lifecycle.js";
import { SessionHistory } from "./sessions/history.js";
import { SessionFiles } from "./storage/files.js";
import { ModelCatalog } from "./models/catalog.js";
import { ModelBinding } from "./models/binding.js";
import { McpConnections } from "./mcp/connections.js";
import { SkillManager } from "./skills/manager.js";
import { ProjectSessions } from "./projects/sessions.js";
import { SessionCommands } from "./execution/commands.js";
import { ParallelSessions } from "./parallel/sessions.js";
import type { Active } from "./sessions/run-state.js";

export type ServiceOptions = {
  skills?: SkillsLoader;
  runner?: Runner;
  provider?: Provider;
  modelId?: string;
  storage?: Storage;
  remote?: RemoteOptions;
  modelOAuth?: OAuthAuth;
  modelTest?: (model: string, key: string) => Promise<void>;
  modelCatalog?: (model: ModelConfig, signal: AbortSignal) => Promise<string[]>;
  classifyRoute?: typeof matchAutoRule;
};

export class AgentService {
  readonly sessions = new SessionStore(this);
  readonly admission = new SessionAdmission(this);
  readonly lifecycle = new RunLifecycle(this);
  readonly history = new SessionHistory(this);
  readonly files = new SessionFiles(this);
  readonly catalog = new ModelCatalog(this);
  readonly binding = new ModelBinding(this);
  readonly mcp = new McpConnections(this);
  readonly skillManager = new SkillManager(this);
  readonly projects = new ProjectSessions(this);
  readonly commands = new SessionCommands(this);
  readonly parallel = new ParallelSessions(this);
  readonly memory = new SessionMemory(this);
  readonly skills: SkillsLoader;
  harness!: Harness;
  settings!: SettingsStore;
  remote!: RemoteMcp;
  modelAuth!: ModelAuth;
  readonly models = createModels({
    credentials: new InMemoryCredentialStore(),
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  private appliedRevision = -1;
  readonly runner: Runner;
  readonly work: WorkAnchor;
  readonly team: ProjectTeam;
  readonly notifications = new Set<(id?: string) => void>();
  readonly registry: Registry = createRegistry();
  readonly runs = new Map<string, Active>();
  terminalRun?: { controller: AbortController; done: Promise<void> };
  private serial: Promise<unknown> = Promise.resolve();
  private closing = false;
  private reopening = false;
  private fatal = false;
  private resolveClosed!: () => void;

  // Service termination survives Harness replacement; fatal failures also settle it.
  readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve;
  });
  private constructor(
    readonly config: Config,
    readonly options: ServiceOptions,
  ) {
    this.skills = options.skills ?? new SkillsLoader(config.dataRoot);
    this.runner = options.runner ?? new WorkerClient();
    this.team = new ProjectTeam({
      harness: () => this.harness,
      runner: this.runner,
      notify: (id) => this.notify(id),
      fatal: () => this.fail(),
      redact: (text) => this.redact(text),
    });
    this.work = new WorkAnchor({
      harness: () => this.harness,
      runner: this.runner,
      notify: (id) => this.notify(id),
      fatal: () => this.fail(),
      redact: (text) => this.redact(text),
      bind: async (id, work, signal, reserve) => {
        const session = await this.sessions.conversation(id);
        const bound = await this.binding.bind(
          {
            ...session,
            modelConfigId: work.connection,
            model: work.model,
            effort: work.effort,
          },
          signal,
          this.settings.snapshot(),
          undefined,
          reserve,
        );
        return bound.draft;
      },
    });
  }

  static async open(
    config: Config,
    options: ServiceOptions = {},
  ): Promise<AgentService> {
    const service = new AgentService(config, options);
    await service.open();
    return service;
  }

  private async open(): Promise<void> {
    await this.skills.validateRoot();
    this.settings = await SettingsStore.open(this.config);
    this.modelAuth = new ModelAuth(this.settings, this.options.modelOAuth);
    this.remote = new RemoteMcp(this.settings, this.options.remote);
    this.applySettings();
    this.registry.install(agentTools(this));
    this.registry.install(workTools(this));
    this.registry.install(projectTools(this));
    this.registry.install(memoryTools(this));
    if (!this.options.storage)
      await finishDeletion(join(this.config.dataRoot, "control"), this.runner);
    await this.openHarness();
  }

  private async openHarness(): Promise<void> {
    const path = join(this.config.dataRoot, "control", conversationDatabase),
      existing = await stat(path).catch(() => null);
    this.harness = await Harness.open(
      this.options.storage ?? (await openNodeSqliteStorage(path)),
      {
        models: this.models,
        registry: this.registry,
        settings: {
          toolExecution: "sequential",
          retry: { enabled: false, maxRetries: 0, baseDelayMs: 500 },
          stream: { maxRetries: 0, timeoutMs: 120000 },
          compaction: { enabled: true, backgroundTokens: 0 },
          restartLimit: 1,
          steeringMode: "all",
        },
        onReport: (report) => {
          if (report.kind === "storage_failed") this.fail();
        },
      },
      ctx,
    );
    if (
      existing?.size &&
      !(await this.harness.snapshot(ConversationsDoc, ctx))
    ) {
      await this.harness.close(ctx);
      throw new Error(
        "Unknown conversation storage; preserve it and select a fresh data set",
      );
    }
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(ConversationsDoc);
      if (state.schemaVersion !== 1)
        throw new Error("Incompatible conversation storage");
      for (const conversation of state.conversations) {
        if (
          !conversation.deletedAt &&
          conversation.status !== "idle" &&
          conversation.status !== "interrupted"
        ) {
          const p = await tx.doc(ProjectDoc, conversation.piId);
          if (p.revision && !p.detached && !p.delivered) {
            await appendPost(tx, conversation.piId, p, {
              kind: "interrupted",
              actor: "system",
              text: "サービスの再起動で作業を中断しました。",
            });
            for (const m of p.members)
              if (m.status === "running" || m.status === "queued") {
                m.status = "interrupted";
                m.activity = "サービス再起動のため中断";
              }
          }
          conversation.status = "interrupted";
          conversation.detail = "サービスの再起動で作業が中断しました。";
          conversation.interruption = "restart";
        }
      }
    }, ctx);
    // Abort recovered scopes before any session can resume scheduling.
    const state = (await this.harness.snapshot(ConversationsDoc, ctx))!;
    const live = state.conversations.filter((c) => !c.deletedAt);
    for (const conversation of live)
      if (conversation.status === "interrupted") {
        const pi = await this.sessions.pi(conversation);
        await pi.abort(ctx, { background: true });
      }
    for (const session of live) await this.work.recover(session);
    const harness = this.harness;
    void harness.closed.then(() => {
      if (!this.closing && !this.reopening && this.harness === harness)
        this.fail();
    });
  }

  management(): PublicSettings {
    const snapshot = this.settings.snapshot();
    const settings = this.settings.public(snapshot);
    return {
      ...settings,
      pending: this.appliedRevision !== settings.revision,
      mcp: settings.mcp.map((s) => ({
        ...s,
        status: !s.enabled
          ? { state: "disabled", message: "無効", tools: [] }
          : (this.mcp.statuses.get(s.id) ?? {
              state: "untested",
              message: "未確認",
              tools: [],
            }),
      })),
      models: settings.models.map((m, index) => ({
        ...m,
        status:
          this.catalog.statuses.get(
            `${m.id}:${snapshot.models[index]!.authVersion ?? ""}`,
          ) ??
          (m.auth === "oauth"
            ? m.authorized
              ? `${m.provider === "github-copilot" ? "GitHub Copilot" : "ChatGPT"} 認証済み`
              : `${m.provider === "github-copilot" ? "GitHub Copilot" : "ChatGPT"} 未認証`
            : m.auth === "adc" || m.auth === "aws"
              ? "外部認証・未確認"
              : m.hasKey
                ? "未確認"
                : "API キー未登録"),
      })),
    };
  }

  async saveSettings(input: unknown) {
    this.assertHealthy();
    await this.settings.save(input);
    this.mcp.statuses.clear();
    this.catalog.statuses.clear();
    this.catalog.accountCatalogs.clear();
    this.notify();
    return this.management();
  }

  applySettings(s = this.settings.snapshot()) {
    if (this.appliedRevision === s.revision) return;
    this.config.instructions = s.instructions;
    Object.assign(this.config.limits, s.limits);
    this.appliedRevision = s.revision;
  }

  exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.serial.then(operation);
    this.serial = result.catch(() => {});
    return result;
  }

  healthy(): boolean {
    return !this.fatal && !this.closing && !this.reopening;
  }

  fail(): void {
    if (this.fatal) return;
    this.fatal = true;
    this.resolveClosed();
    this.notify();
  }

  assertHealthy(): void {
    if (!this.healthy())
      throw new AppError(
        503,
        "保存基盤を停止しています。サービスを確認・再起動してください",
      );
  }

  sanitize<T>(value: T): T {
    // Bounded previews or partial provider chunks can end in a split surrogate.
    if (typeof value === "string")
      return this.redact(value).toWellFormed() as T;
    if (Array.isArray(value))
      return value.map((item) => this.sanitize(item)) as T;
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, this.sanitize(item)]),
      ) as T;
    return value;
  }

  redact(text: string) {
    return this.settings.redact(text);
  }

  notify(id?: string): void {
    if (id) this.projects.recordChange(id);
    for (const listener of this.notifications) listener(id);
  }

  get busy() {
    return (
      this.admission.preparingCount > 0 ||
      this.work.busy ||
      this.runs.size > 0 ||
      this.terminalRun !== undefined ||
      this.skillManager.busy
    );
  }

  async terminal(io: TerminalIO, signal: AbortSignal): Promise<void> {
    const run = await this.exclusive(async () => {
      this.assertHealthy();
      signal.throwIfAborted();
      if (!this.runner.terminal)
        throw new AppError(503, "ターミナルを利用できません");
      if (this.terminalRun)
        throw new AppError(409, "別のターミナルが開いています");
      const controller = new AbortController();
      const done = this.runner.terminal(
        io,
        AbortSignal.any([controller.signal, signal]),
      );
      return (this.terminalRun = { controller, done });
    });
    try {
      await run.done;
    } catch (error) {
      if (error instanceof WorkerCleanupError) this.fail();
      throw error;
    } finally {
      await this.exclusive(async () => {
        this.terminalRun = undefined;
        await this.skillManager.publish();
      });
    }
  }

  async deleteConversation(id: string): Promise<{ id: string }> {
    return this.exclusive(async () => {
      this.assertHealthy();
      const conversation = (await this.sessions.records()).find(
        (item) => item.id === id,
      );
      if (!conversation) throw new AppError(404, "セッションがありません");
      if (conversation.deletedAt) return { id };
      if (
        this.busy ||
        conversation.status === "running" ||
        conversation.status === "stopping"
      )
        throw new AppError(
          409,
          "実行中のセッションやターミナルを停止してから削除してください",
        );
      if (this.options.storage)
        throw new AppError(503, "この保存方式では完全削除を利用できません");
      this.reopening = true;
      try {
        const control = join(this.config.dataRoot, "control");
        await requestDeletion(control, id);
        await this.harness.close(ctx);
        await finishDeletion(control, this.runner);
        await this.openHarness();
      } catch {
        this.fail();
        throw new AppError(
          503,
          "削除が完了していません。サービスを再起動して削除状態を確認してください",
        );
      } finally {
        this.reopening = false;
      }
      this.notify(id);
      return { id };
    });
  }

  async mixedQuestionRound(piId: ConversationId, context: Context) {
    const tools = (await this.harness.snapshot(LiveDoc, piId, context))?.tools;
    return (
      !!tools &&
      tools.length > 1 &&
      tools.some((tool) => tool.name === questionTool && !tool.unoffered)
    );
  }

  async toolConversation(piId: ConversationId): Promise<string> {
    this.assertHealthy();
    const active = [...this.runs.values()].find((run) => run.piId === piId);
    if (!active) throw new Error("No active conversation");
    const conversation = await this.sessions.conversation(active.id);
    if (
      conversation.piId !== piId ||
      conversation.status !== "running" ||
      !conversation.deadlineAt ||
      conversation.deadlineAt <= Date.now()
    )
      throw new Error("Tool dispatch stopped");
    return active.id;
  }

  async close(): Promise<void> {
    if (this.closing) return;
    try {
      const pending = await this.exclusive(async () => {
        const pending = this.admission.close();
        await this.work.close();
        return pending;
      });
      await Promise.allSettled(pending);
      for (const active of this.runs.values()) {
        if (!this.fatal)
          await this.lifecycle.stop(
            active.id,
            "サービスの終了で作業が中断しました。",
            "restart",
          );
        active.controller.abort();
        clearTimeout(active.timer);
        for (const signer of active.signers) await signer.close();
        await active.command?.stop();
      }
      this.closing = true;
      this.terminalRun?.controller.abort();
      await this.terminalRun?.done.catch(() => {});
      await this.modelAuth.close();
      this.notify();
      await this.harness.close(ctx);
      await this.runner.close();
      await this.lifecycle.drain();
    } catch (error) {
      this.fail();
      throw error;
    } finally {
      this.resolveClosed();
    }
  }
}
