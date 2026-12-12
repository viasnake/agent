import type { ModelOptions } from "../api/contracts.js";
import { autoModelId, matchAutoRule } from "./routing.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type { Provider, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  assertModelEffort,
  chatgptTestModel,
  copilotAccountModels,
  openaiAccountModels,
  modelEfforts,
  modelProvider,
  modelTestFailure,
} from "./providers.js";
import { modelCredential } from "../config/settings.js";
import type { AutoModelConfig, ModelConfig } from "../config/settings.js";
import { ConversationsDoc } from "../sessions/state.js";
import { AppError } from "../security.js";
import type { AgentService } from "../app.js";

export class ModelCatalog {
  constructor(
    private readonly app: Pick<
      AgentService,
      | "assertHealthy"
      | "harness"
      | "healthy"
      | "management"
      | "options"
      | "redact"
      | "sanitize"
      | "settings"
    >,
  ) {}

  readonly statuses = new Map<string, string>();

  readonly accountCatalogs = new Map<
    string,
    { expires: number; result: Promise<{ catalog: string[]; error?: string }> }
  >();

  async options(): Promise<ModelOptions> {
    const snapshot = this.app.settings.snapshot();
    const currentKeys = new Set(
      snapshot.models.map((model) => `${model.id}:${model.authVersion ?? ""}`),
    );
    for (const [key, entry] of this.accountCatalogs)
      if (!currentKeys.has(key) || entry.expires <= Date.now())
        this.accountCatalogs.delete(key);
    const models = await Promise.all(
      snapshot.models.map(async (config) => {
        const { id, name, provider } = config;
        const source = modelCredential(config)
          ? modelProvider(config)
          : undefined;
        const account = source
          ? await this.connectionCatalog(config, source)
          : { catalog: [], error: undefined };
        const visible = new Set(account.catalog);
        const efforts =
          source && visible.size
            ? Object.fromEntries(
                (this.app.options.provider ?? source)
                  .getModels()
                  .filter((model) => visible.has(model.id))
                  .map((model) => [model.id, modelEfforts(model)]),
              )
            : {};
        return {
          id,
          name:
            name ||
            (provider === "github-copilot"
              ? "GitHub Copilot"
              : config.auth === "oauth"
                ? "ChatGPT"
                : provider === "openai"
                  ? "OpenAI API"
                  : provider),
          provider,
          available: !!source,
          catalog: [...visible],
          error: account.error,
          efforts,
        };
      }),
    );
    this.app.assertHealthy();
    const state = await this.app.harness.snapshot(ConversationsDoc, ctx);
    if (this.app.settings.revision !== snapshot.revision)
      throw new AppError(409, "接続が変更されました。再読み込みしてください");
    const auto = snapshot.autoModel;
    const autoConnection = models.find(
      (model) => model.id === auto?.connectionId,
    );
    return this.app.sanitize({
      models,
      autoAvailable:
        !!auto && !!autoConnection?.catalog.includes(auto.fallback),
      autoEfforts: (auto && autoConnection?.efforts[auto.fallback]) ?? [],
      recentModels: state?.recentModels ?? [],
    });
  }

  private async connectionCatalog(
    config: ModelConfig,
    provider: Provider,
  ): Promise<{ catalog: string[]; error?: string }> {
    if (!["openai", "github-copilot"].includes(config.provider))
      return {
        catalog: provider.getModels().map((model) => model.id),
      };
    const key = `${config.id}:${config.authVersion ?? ""}`;
    let entry = this.accountCatalogs.get(key);
    if (!entry || entry.expires <= Date.now()) {
      const result = (async () => {
        try {
          const signal = AbortSignal.timeout(10000);
          if (this.app.options.modelCatalog)
            return {
              catalog: await this.app.options.modelCatalog(config, signal),
            };
          const credentials = this.app.settings.credentials(config);
          const models = createModels({
            credentials,
            authContext: {
              env: async () => undefined,
              fileExists: async () => false,
            },
          });
          models.setProvider(provider);
          if (config.provider === "github-copilot") {
            const catalog = await copilotAccountModels(
              models,
              credentials,
              signal,
            );
            return {
              catalog,
              ...(!catalog.length
                ? { error: "利用できるモデルがありません" }
                : {}),
            };
          }
          return {
            catalog: await openaiAccountModels(
              models,
              signal,
              config.auth === "oauth" ? "oauth" : "api_key",
            ),
          };
        } catch (error) {
          return { catalog: [], error: modelTestFailure(error) };
        }
      })();
      entry = {
        expires: Math.min(
          Date.now() + 60000,
          config.provider === "github-copilot"
            ? (config.oauth?.expires ?? Infinity)
            : Infinity,
        ),
        result,
      };
      this.accountCatalogs.set(key, entry);
    }
    return entry.result;
  }

  autoConnection(settings = this.app.settings.snapshot()) {
    const config = settings.autoModel;
    const connection =
      config && settings.models.find((m) => m.id === config.connectionId);
    if (!config || !connection || !modelCredential(connection))
      throw new AppError(409, "設定のモデルで Auto を設定してください");
    return { config, connection };
  }

  async routeAuto(
    config: AutoModelConfig,
    connection: ModelConfig,
    text: string,
    reusableModel: string | undefined,
    revision: number,
    effort?: ModelThinkingLevel,
  ) {
    const source = modelProvider(connection);
    const { catalog } = await this.connectionCatalog(connection, source);
    const visible = new Set(catalog);
    const models = (this.app.options.provider ?? source).getModels();
    const available = new Map(
      models
        .filter((model) => visible.has(model.id))
        .map((model) => [model.id, model]),
    );
    const fallback = available.get(config.fallback);
    if (!fallback)
      throw new AppError(
        409,
        "Auto の既定モデルを利用できません。設定のモデルを確認してください",
      );
    assertModelEffort(fallback, effort);
    const compatible = config.rules.filter((rule) => {
      const model = available.get(rule.model);
      // Preserve support for the existing transcript, including images in prior turns.
      return (
        model &&
        (!effort || modelEfforts(model).includes(effort)) &&
        model.api === fallback.api &&
        model.contextWindow >= fallback.contextWindow &&
        fallback.input.every((input) => model.input.includes(input))
      );
    });
    if (
      reusableModel &&
      compatible.some((rule) => rule.model === reusableModel)
    )
      return reusableModel;
    if (!text || !this.app.healthy() || this.app.settings.revision !== revision)
      return fallback.id;
    const rules = compatible.filter(
      (rule) => this.app.redact(rule.condition) === rule.condition,
    );
    if (!rules.length) return fallback.id;
    const signal = AbortSignal.timeout(900);
    try {
      const id = await (this.app.options.classifyRoute ?? matchAutoRule)(
        config,
        text,
        rules,
        signal,
      );
      if (!signal.aborted)
        return rules.find((rule) => rule.id === id)?.model ?? fallback.id;
    } catch {
      // A classifier outage must not prevent an otherwise valid default response.
    }
    return fallback.id;
  }

  selectedModel(
    config: ModelConfig | undefined,
    requested?: string,
    effort?: ModelThinkingLevel,
  ) {
    const catalog = (
      config ? modelProvider(config) : openaiProvider()
    ).getModels();
    const id = requested ?? this.app.options.modelId ?? catalog[0]?.id;
    const model =
      this.app.options.provider?.getModels().find((m) => m.id === id) ??
      catalog.find((m) => m.id === id);
    if (requested && !model)
      throw new AppError(400, "モデルを選び直してください");
    assertModelEffort(model, effort);
    return id ?? null;
  }

  async testModel(id: string) {
    const model = this.app.settings.snapshot().models.find((m) => m.id === id);
    if (!model || !modelCredential(model))
      throw new AppError(400, "モデルの認証情報を登録してください");
    try {
      // Connection tests use the configured provider, never an injected conversation model.
      const provider = modelProvider(model);
      let modelId = provider.getModels()[0]?.id;
      if (!modelId) throw new Error("No model available");
      if (this.app.options.modelTest)
        await this.app.options.modelTest(
          modelId,
          modelCredential(model)!.type === "oauth"
            ? model.oauth!.access
            : (model.key ?? ""),
        );
      else {
        const credentials = this.app.settings.credentials(model);
        const models = createModels({
          credentials,
          authContext: {
            env: async () => undefined,
            fileExists: async () => false,
          },
        });
        models.setProvider(provider);
        const signal = AbortSignal.timeout(30000);
        if (model.provider === "openai" && model.auth === "oauth")
          modelId = await chatgptTestModel(models, signal);
        if (model.provider === "github-copilot") {
          const available = await copilotAccountModels(
            models,
            credentials,
            signal,
          );
          modelId = available[0];
          if (!modelId) throw new AppError(400, "利用できるモデルがありません");
        }
        const selected = models.getModel(model.provider, modelId);
        if (!selected) throw new Error("Unknown model");
        const result = await models.completeSimple(
          selected,
          {
            messages: [
              { role: "user", content: "Reply OK.", timestamp: Date.now() },
            ],
          },
          { maxTokens: 32, signal, maxRetries: 0 },
        );
        if (result.stopReason === "error" || result.stopReason === "aborted")
          throw new Error(result.errorMessage ?? "Model unavailable");
        if (result.stopReason !== "stop") throw new AppError(502, "応答未完了");
      }
      this.statuses.set(`${id}:${model.authVersion ?? ""}`, "接続成功");
    } catch (error) {
      this.statuses.set(
        `${id}:${model.authVersion ?? ""}`,
        modelTestFailure(error),
      );
    }
    return this.app.management();
  }

  configuredModel(
    modelId: string,
    model?: string,
    effort?: ModelThinkingLevel,
  ) {
    if (modelId === autoModelId) {
      if (model !== undefined && model !== autoModelId)
        throw new AppError(400, "モデルを選び直してください");
      const { connection, config } = this.autoConnection();
      if (effort) this.selectedModel(connection, config.fallback, effort);
      return autoModelId;
    }
    const config = this.app.settings
      .snapshot()
      .models.find((m) => m.id === modelId);
    if (!config) throw new AppError(400, "モデルを選び直してください");
    return this.selectedModel(config, model, effort);
  }
}
