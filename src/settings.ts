import { autoRoutingLimits } from "./model-routing-policy.js";
import { randomUUID } from "node:crypto";
import {
  open,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type {
  Credential,
  CredentialStore,
  OAuthCredential,
} from "@earendil-works/pi-ai";
import type { Config } from "./config.js";
import { privateFile } from "./config.js";
import { DEFAULT_LIMITS } from "./state.js";
import { AppError } from "./security.js";
import { modelEffortLevels } from "./model-providers.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import {
  sharedCredentials,
  workCredentialInput,
  workEnvironment,
  type WorkCredential,
} from "./work-credentials.js";
import { generateSshKey, sshPublicKey } from "./ssh-agent.js";

const secret = z.string().max(16384);
const identifier = z.string().uuid();
const modelEffort = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ModelEffort = z.infer<typeof modelEffort>;
export const modelInput = z
  .object({
    id: identifier,
    provider: z.enum([
      "openai",
      "github-copilot",
      "anthropic",
      "google",
      "google-vertex",
      "amazon-bedrock",
    ]),
    images: z.boolean().optional(),
    efforts: z.record(z.string().min(1).max(200), modelEffort).optional(),
    // Legacy model choices remain readable; new entries only configure credentials.
    model: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().max(100).optional(),
    key: secret.optional(),
    auth: z.enum(["api_key", "oauth", "adc", "aws"]).optional(),
    project: z
      .string()
      .regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/)
      .optional(),
    location: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,62}$/)
      .optional(),
    region: z
      .string()
      .regex(/^[a-z]{2}(?:-[a-z]+)+-\d+$/)
      .optional(),
    profile: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((model, ctx) => {
    const validAuth =
      model.provider === "google-vertex"
        ? model.auth === "adc"
        : model.provider === "amazon-bedrock"
          ? ["aws", "api_key"].includes(model.auth ?? "api_key")
          : model.provider === "github-copilot"
            ? model.auth === "oauth"
            : model.provider === "openai"
              ? ["oauth", "api_key"].includes(model.auth ?? "api_key")
              : !model.auth || model.auth === "api_key";
    if (!validAuth)
      ctx.addIssue({
        code: "custom",
        message: "Authentication does not match the provider",
        path: ["auth"],
      });
    if (
      model.provider === "google-vertex" &&
      (!model.project || !model.location)
    )
      ctx.addIssue({
        code: "custom",
        message: "Vertex AI requires project and location",
        path: [model.project ? "location" : "project"],
      });
    if (model.provider === "amazon-bedrock" && !model.region)
      ctx.addIssue({
        code: "custom",
        message: "Bedrock requires region",
        path: ["region"],
      });
    for (const field of ["project", "location", "region", "profile"] as const) {
      const provider = ["project", "location"].includes(field)
        ? "google-vertex"
        : "amazon-bedrock";
      if (model[field] !== undefined && model.provider !== provider)
        ctx.addIssue({
          code: "custom",
          message: `${field} does not match the provider`,
          path: [field],
        });
    }
  });
export const mcpInput = z
  .object({
    id: identifier,
    name: z.string().trim().min(1).max(100),
    enabled: z.boolean(),
    transport: z.enum(["stdio", "http"]),
    command: z.string().max(1000).default(""),
    args: z.array(z.string().max(4000)).max(100).default([]),
    env: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), secret)
      .optional(),
    envKeep: z
      .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/))
      .max(100)
      .optional(),
    url: z.string().max(2000).default(""),
    // Explicit host grants apply to private addresses, never loopback or metadata.
    privateHosts: z
      .array(
        z
          .string()
          .regex(/^[a-zA-Z0-9.-]+$/)
          .max(253),
      )
      .max(20)
      .default([]),
    auth: z.enum(["none", "bearer", "oauth"]).default("none"),
    bearer: secret.optional(),
    clientId: z.string().max(1000).default(""),
    clientSecret: secret.optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.transport === "stdio") {
      if (!s.command.startsWith("/") || s.auth !== "none")
        ctx.addIssue({
          code: "custom",
          path: [!s.command.startsWith("/") ? "command" : "auth"],
          message:
            "stdio requires an absolute command and environment authentication",
        });
    } else {
      try {
        const u = new URL(s.url);
        if (
          !["https:", "http:"].includes(u.protocol) ||
          (u.protocol === "http:" && s.auth !== "none") ||
          u.username ||
          u.password ||
          u.hash
        )
          throw new Error();
      } catch {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: "HTTP(S) URL required; authentication requires HTTPS",
        });
      }
    }
  });
const autoModelInput = z
  .object({
    connectionId: identifier,
    fallback: z.string().trim().min(1).max(200),
    rules: z
      .array(
        z
          .object({
            id: identifier,
            condition: z
              .string()
              .trim()
              .min(1)
              .max(autoRoutingLimits.condition),
            model: z.string().trim().min(1).max(200),
          })
          .strict(),
      )
      .max(autoRoutingLimits.rules),
    accountId: z.string().regex(/^[a-f0-9]{32}$/),
    token: z.string().trim().min(1).max(1024).optional(),
  })
  .strict();
export type AutoModelConfig = z.infer<typeof autoModelInput> & {
  token: string;
};

const projectModel = z
  .object({
    connectionId: identifier,
    model: z.string().trim().min(1).max(200),
  })
  .strict();
const projectModels = z
  .object({
    workers: z
      .array(
        projectModel
          .extend({ specialty: z.string().trim().max(160).optional() })
          .strict(),
      )
      .max(4)
      .refine(
        (entries) =>
          new Set(entries.map((e) => JSON.stringify([e.connectionId, e.model])))
            .size === entries.length,
      ),
    reviewer: projectModel.optional(),
  })
  .strict();
export type ProjectModelSelection = z.infer<typeof projectModel>;

export const settingsInput = z
  .object({
    revision: z.number().int().nonnegative(),
    models: z.array(modelInput).max(10),
    defaultModel: identifier.nullable(),
    autoModel: autoModelInput.nullable().optional(),
    projectModels: projectModels.nullable().optional(),
    mcp: z.array(mcpInput).max(10),
    workCredentials: z.array(workCredentialInput).max(32).optional(),
    instructions: z.string().max(16000),
    limits: z
      .object({
        modelRequests: z
          .number()
          .int()
          .min(1)
          .max(DEFAULT_LIMITS.modelRequests),
        runSeconds: z.number().int().min(1).max(DEFAULT_LIMITS.runSeconds),
        commandSeconds: z
          .number()
          .int()
          .min(1)
          .max(DEFAULT_LIMITS.commandSeconds),
      })
      .strict(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (
      s.autoModel &&
      (!s.models.some((m) => m.id === s.autoModel?.connectionId) ||
        new Set(s.autoModel.rules.map((rule) => rule.id)).size !==
          s.autoModel.rules.length ||
        new Set(s.autoModel.rules.map((rule) => rule.condition.toLowerCase()))
          .size !== s.autoModel.rules.length)
    )
      ctx.addIssue({
        code: "custom",
        path: ["autoModel", "rules"],
        message: "Invalid connection or duplicate routing rules",
      });
    if (
      new Set(s.models.map((m) => m.id)).size !== s.models.length ||
      new Set(s.mcp.map((m) => m.id)).size !== s.mcp.length ||
      new Set(s.workCredentials?.map((c) => c.id)).size !==
        (s.workCredentials?.length ?? 0) ||
      (s.defaultModel && !s.models.some((m) => m.id === s.defaultModel))
    )
      ctx.addIssue({
        code: "custom",
        message: "Invalid or duplicate identifier",
      });
  });
export type SettingsInput = z.infer<typeof settingsInput>;
export type McpConfig = z.infer<typeof mcpInput> & {
  authVersion?: number;
  oauth?: {
    client?: OAuthClientInformationMixed;
    tokens?: OAuthTokens;
    expiresAt?: number;
  };
};
export type ModelConfig = z.infer<typeof modelInput> & {
  authVersion?: string;
  oauth?: OAuthCredential;
};
export function modelCredential(model: ModelConfig): Credential | undefined {
  if (model.auth === "adc")
    return {
      type: "api_key",
      env: {
        GOOGLE_CLOUD_PROJECT: model.project!,
        GOOGLE_CLOUD_LOCATION: model.location!,
      },
    };
  if (model.auth === "aws")
    return {
      type: "api_key",
      env: {
        AWS_REGION: model.region!,
        ...(model.profile ? { AWS_PROFILE: model.profile } : {}),
      },
    };
  return model.auth === "oauth"
    ? model.oauth
    : model.key
      ? { type: "api_key", key: model.key }
      : undefined;
}
export type Settings = Omit<
  SettingsInput,
  "mcp" | "models" | "workCredentials" | "autoModel"
> & {
  models: ModelConfig[];
  autoModel?: AutoModelConfig;
  hostId: string;
  schemaVersion: 1;
  workCredentials: WorkCredential[];
  mcp: McpConfig[];
};
export function connectionIdentity(s: McpConfig): string {
  return JSON.stringify([
    s.transport,
    s.url,
    s.auth,
    s.clientId,
    s.clientSecret,
    s.privateHosts,
    s.authVersion,
  ]);
}
export class SettingsStore {
  private value!: Settings;
  private retainedSecrets = new Set<string>();
  private serial: Promise<unknown> = Promise.resolve();
  private constructor(private path: string) {}
  static async open(config: Config): Promise<SettingsStore> {
    const store = new SettingsStore(
      join(config.dataRoot, "control/settings-v1.json"),
    );
    const info = await stat(store.path).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (info) {
      if (
        !info.isFile() ||
        info.uid !== process.getuid?.() ||
        (info.mode & 0o077) !== 0 ||
        info.size > 1024 * 1024 ||
        (await realpath(store.path)) !== resolve(store.path)
      )
        throw new Error("Unsafe settings file");
      const saved = JSON.parse(await readFile(store.path, "utf8")) as Settings;
      if (
        saved.schemaVersion !== 1 ||
        (saved.autoModel && !saved.autoModel.token)
      )
        throw new Error("Unknown settings version; preserve data");
      const { schemaVersion: _, hostId: __, ...savedInput } = saved;
      const parsed = settingsInput.parse({
        ...savedInput,
        models: saved.models.map(({ oauth: _, authVersion: __, ...s }) => s),
        mcp: saved.mcp.map(({ oauth: _, authVersion: __, ...s }) => s),
        workCredentials: saved.workCredentials?.map((c) =>
          c.kind === "ssh"
            ? { id: c.id, name: c.name, kind: c.kind, privateKey: c.privateKey }
            : c,
        ),
      });
      store.value = {
        ...parsed,
        autoModel: parsed.autoModel?.token
          ? { ...parsed.autoModel, token: parsed.autoModel.token }
          : undefined,
        schemaVersion: 1,
        workCredentials: await store.mergeCredentials(
          parsed.workCredentials ?? [],
        ),
        hostId: saved.hostId ? identifier.parse(saved.hostId) : randomUUID(),
        models: parsed.models.map((s) => ({
          ...s,
          oauth: saved.models.find((v) => v.id === s.id)?.oauth,
          authVersion: saved.models.find((v) => v.id === s.id)?.authVersion,
        })),
        mcp: parsed.mcp.map((s) => ({
          ...s,
          oauth: saved.mcp.find((v) => v.id === s.id)?.oauth,
          authVersion: saved.mcp.find((v) => v.id === s.id)?.authVersion,
        })),
      };
      if (!saved.hostId) await store.write(store.value);
    } else {
      let key = "";
      if (config.model)
        try {
          key = await privateFile(config.model.keyFile);
        } catch {
          /* Configure missing credentials through the local UI. */
        }
      const modelId = config.model ? randomUUID() : null;
      store.value = {
        schemaVersion: 1,
        hostId: randomUUID(),
        revision: 0,
        workCredentials: [],
        models: config.model
          ? [{ id: modelId!, provider: "openai", model: config.model.id, key }]
          : [],
        defaultModel: modelId,
        mcp: config.mcp.map((s) => ({
          ...s,
          id: randomUUID(),
          enabled: true,
          transport: "stdio",
          url: "",
          privateHosts: [],
          auth: "none",
          clientId: "",
        })),
        instructions: config.instructions,
        limits: {
          modelRequests: config.limits.modelRequests,
          runSeconds: config.limits.runSeconds,
          commandSeconds: config.limits.commandSeconds,
        },
      };
      await store.write(store.value);
    }
    return store;
  }
  snapshot(): Settings {
    return structuredClone(this.value);
  }
  public() {
    const { hostId: _, ...s } = this.snapshot();
    return {
      ...s,
      schemaVersion: undefined,
      workCredentials: s.workCredentials,
      models: s.models.map(({ authVersion: _, ...m }) => ({
        ...m,
        hasKey: !!m.key,
        authorized: !!m.oauth,
      })),
      mcp: s.mcp.map(({ authVersion: _, ...m }) => ({
        ...m,
        envNames: Object.keys(m.env ?? {}),
        hasBearer: !!m.bearer,
        hasClientSecret: !!m.clientSecret,
        authorized: !!m.oauth?.tokens,
      })),
    };
  }
  secrets(): string[] {
    return [
      ...this.retainedSecrets,
      this.value.autoModel?.token ?? "",
      ...this.value.workCredentials.flatMap((c) =>
        c.kind === "env"
          ? Object.values(c.env)
          : [
              c.privateKey,
              ...c.privateKey
                .split("\n")
                .filter((line) => line && !line.startsWith("-----")),
            ],
      ),
      ...this.value.models.flatMap((m) => [
        m.key ?? "",
        m.oauth?.access ?? "",
        m.oauth?.refresh ?? "",
      ]),
      ...this.value.mcp.flatMap((m) => [
        m.bearer ?? "",
        m.clientSecret ?? "",
        ...Object.values(m.env ?? {}),
        m.oauth?.tokens?.access_token ?? "",
        m.oauth?.tokens?.refresh_token ?? "",
        m.oauth?.client?.client_secret ?? "",
      ]),
    ].filter(Boolean);
  }
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.serial.then(fn);
    this.serial = result.catch(() => {});
    return result;
  }
  private async mergeCredentials(
    input: NonNullable<SettingsInput["workCredentials"]>,
  ): Promise<WorkCredential[]> {
    const result: WorkCredential[] = [];
    for (const c of input) {
      const old = this.value?.workCredentials.find(
        (entry) => entry.id === c.id,
      );
      if (old && old.kind !== c.kind)
        throw new AppError(409, "クレデンシャルの種類は変更できません");
      if (c.kind === "env") {
        const previous = old?.kind === "env" ? old.env : {};
        if (c.envKeep?.some((name) => !Object.hasOwn(previous, name)))
          throw new AppError(
            409,
            "保存済みの環境変数がありません。設定を読み直してください",
          );
        const env =
          c.envKeep === undefined
            ? (c.env ?? previous)
            : {
                ...Object.fromEntries(
                  c.envKeep.map((name) => [name, previous[name]!]),
                ),
                ...c.env,
              };
        workEnvironment.parse(env);
        if (!Object.keys(env).length)
          throw new AppError(400, "環境変数を追加してください");
        result.push({ id: c.id, name: c.name, kind: c.kind, env });
      } else {
        if (c.generateKey && (old || c.privateKey))
          throw new AppError(
            409,
            "鍵の生成は新しい SSH クレデンシャルで行ってください",
          );
        const privateKey = c.generateKey
          ? await generateSshKey()
          : (c.privateKey ??
            (old?.kind === "ssh" ? old.privateKey : undefined));
        if (!privateKey)
          throw new AppError(400, "SSH 秘密鍵を登録してください");
        const publicKey =
          old?.kind === "ssh" && old.privateKey === privateKey
            ? old.publicKey
            : await sshPublicKey(privateKey);
        result.push({
          id: c.id,
          name: c.name,
          kind: c.kind,
          privateKey,
          publicKey,
        });
      }
    }
    return result;
  }
  async save(input: unknown): Promise<void> {
    const parsed = settingsInput.parse(input);
    return this.exclusive(async () => {
      if (parsed.revision !== this.value.revision)
        throw new AppError(409, "設定が更新されています。読み直してください");
      const oldAuto = this.value.autoModel;
      const auto = parsed.autoModel === undefined ? oldAuto : parsed.autoModel;
      const token =
        auto?.token ??
        (oldAuto?.accountId === auto?.accountId ? oldAuto?.token : undefined);
      if (
        auto &&
        (!token || !parsed.models.some((m) => m.id === auto.connectionId))
      )
        throw new AppError(
          400,
          "Auto のモデル接続と Workers AI のトークンを確認してください",
        );
      const team =
        parsed.projectModels === undefined
          ? this.value.projectModels
          : parsed.projectModels;
      if (
        team &&
        [...team.workers, ...(team.reviewer ? [team.reviewer] : [])].some(
          (role) => !parsed.models.some((m) => m.id === role.connectionId),
        )
      )
        throw new AppError(
          400,
          "スレッドで使うモデルの接続を選び直してください",
        );
      const next: Settings = {
        ...parsed,
        projectModels: team,
        autoModel: auto && token ? { ...auto, token } : undefined,
        schemaVersion: 1,
        hostId: this.value.hostId,
        revision: parsed.revision + 1,
        workCredentials:
          parsed.workCredentials === undefined
            ? this.value.workCredentials
            : await this.mergeCredentials(parsed.workCredentials),
        models: parsed.models.map((m) => {
          const old = this.value.models.find((v) => v.id === m.id);
          const same =
            old?.provider === m.provider &&
            (old?.auth ?? "api_key") === (m.auth ?? "api_key") &&
            (["project", "location", "region", "profile"] as const).every(
              (key) => old?.[key] === m[key],
            );
          const key = ["oauth", "adc", "aws"].includes(m.auth ?? "api_key")
            ? undefined
            : (m.key ?? (same ? old?.key : undefined));
          const previousEfforts = same ? old?.efforts : undefined;
          const efforts = m.efforts ?? previousEfforts;
          // An SDK catalog change must not block unrelated settings edits.
          const changed = Object.entries(m.efforts ?? {}).filter(
            ([id, effort]) => previousEfforts?.[id] !== effort,
          );
          const supported = modelEffortLevels(
            m,
            changed.map(([id]) => id),
          );
          if (changed.some(([id, effort]) => !supported[id]?.includes(effort)))
            throw new AppError(
              400,
              "このモデルで利用できる推論の強さを選んでください",
            );
          return {
            ...m,
            key,
            efforts:
              efforts && Object.keys(efforts).length ? efforts : undefined,
            oauth: same && m.auth === "oauth" ? old?.oauth : undefined,
            authVersion:
              old && same && key === old.key ? old.authVersion : randomUUID(),
          };
        }),
        mcp: parsed.mcp.map(({ envKeep, ...m }) => {
          const old = this.value.mcp.find((v) => v.id === m.id);
          const sameTarget =
            old?.transport === m.transport &&
            old?.url === m.url &&
            old?.command === m.command;
          const merged = {
            ...m,
            env:
              envKeep !== undefined
                ? {
                    ...Object.fromEntries(
                      envKeep
                        .filter(
                          (key) =>
                            sameTarget && Object.hasOwn(old?.env ?? {}, key),
                        )
                        .map((key) => [key, old!.env![key]!]),
                    ),
                    ...m.env,
                  }
                : (m.env ?? (sameTarget ? old?.env : undefined)),
            bearer: m.bearer ?? (sameTarget ? old?.bearer : undefined),
            clientSecret:
              m.clientSecret ??
              (sameTarget && old?.clientId === m.clientId
                ? old?.clientSecret
                : undefined),
          };
          const sameConnection =
            old &&
            connectionIdentity({ ...old, authVersion: undefined }) ===
              connectionIdentity(merged);
          return {
            ...merged,
            authVersion: (old?.authVersion ?? 0) + (sameConnection ? 0 : 1),
            oauth: sameConnection ? old.oauth : undefined,
          };
        }),
      };
      sharedCredentials(next.workCredentials);
      await this.write(next);
      this.value = next;
    });
  }
  async setModelOAuth(
    id: string,
    version: string | undefined,
    credential?: OAuthCredential,
  ): Promise<void> {
    return this.exclusive(async () => {
      const next = this.snapshot(),
        model = next.models.find((m) => m.id === id);
      if (!model || model.auth !== "oauth" || model.authVersion !== version)
        throw new AppError(
          409,
          "モデル設定が変更されています。認証をやり直してください",
        );
      model.oauth = credential;
      model.authVersion = randomUUID();
      next.revision++;
      await this.write(next);
      this.value = next;
    });
  }
  // Pi serializes refresh through this store. Persist rotated tokens before releasing
  // the lock; a deleted/replaced login must never be restored by an older run.
  credentials(model: ModelConfig): CredentialStore {
    let snapshot = structuredClone(modelCredential(model));
    const current = () => {
      const saved = this.value.models.find((m) => m.id === model.id);
      return saved?.authVersion === model.authVersion ? saved : undefined;
    };
    return {
      read: async (provider) => {
        if (provider !== model.provider) return undefined;
        const saved = current();
        return structuredClone(saved ? modelCredential(saved) : snapshot);
      },
      list: async () =>
        snapshot ? [{ providerId: model.provider, type: snapshot.type }] : [],
      delete: async () => {
        throw new Error("Use model settings to disconnect");
      },
      modify: async (provider, fn, options) =>
        this.exclusive(async () => {
          options?.signal?.throwIfAborted();
          if (provider !== model.provider)
            throw new Error("Unknown model provider");
          const saved = current();
          if (!saved)
            throw new AppError(409, "モデルの認証情報が変更されています");
          const updated = await fn(structuredClone(modelCredential(saved)));
          if (updated) {
            if (updated.type !== "oauth" || saved.auth !== "oauth")
              throw new Error("Unexpected credential update");
            const next = this.snapshot();
            next.models.find((m) => m.id === model.id)!.oauth = updated;
            await this.write(next);
            this.value = next;
            snapshot = structuredClone(updated);
          }
          return updated ?? modelCredential(saved);
        }),
    };
  }
  async oauth(
    id: string,
    identity: string,
    update: (value: NonNullable<McpConfig["oauth"]>) => void,
  ): Promise<void> {
    return this.exclusive(async () => {
      const next = this.snapshot(),
        server = next.mcp.find((s) => s.id === id);
      if (!server || connectionIdentity(server) !== identity)
        throw new AppError(
          409,
          "MCP 設定が変更されています。認証をやり直してください",
        );
      server.oauth ??= {};
      update(server.oauth);
      await this.write(next);
      this.value = next;
    });
  }
  async beginOAuth(id: string): Promise<McpConfig> {
    return this.exclusive(async () => {
      const next = this.snapshot(),
        server = next.mcp.find((s) => s.id === id);
      if (!server || server.transport !== "http" || server.auth !== "oauth")
        throw new AppError(400, "OAuth MCP を選択してください");
      server.authVersion = (server.authVersion ?? 0) + 1;
      server.oauth = { client: server.oauth?.client };
      await this.write(next);
      this.value = next;
      return structuredClone(server);
    });
  }
  async disconnect(id: string): Promise<void> {
    return this.exclusive(async () => {
      const next = this.snapshot(),
        server = next.mcp.find((s) => s.id === id);
      if (!server) throw new AppError(404, "MCP がありません");
      server.oauth = undefined;
      server.authVersion = (server.authVersion ?? 0) + 1;
      server.bearer = "";
      server.clientSecret = "";
      server.env = {};
      next.revision++;
      await this.write(next);
      this.value = next;
    });
  }
  private async write(value: Settings): Promise<void> {
    if (Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024)
      throw new AppError(413, "設定の保存上限に達しました");
    for (const secret of this.value ? this.secrets() : [])
      this.retainedSecrets.add(secret);
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(value));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.path);
      const dir = await open(dirname(this.path), "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
}
