import type { Extension } from "@earendil-works/pi-durable";
import type { McpConfig, Settings } from "../config/settings.js";
import type { McpStatus } from "./remote.js";
import { AppError } from "../security.js";
import { mcpTools } from "./tools.js";
import type { AgentService } from "../app.js";

export class McpConnections {
  constructor(
    private readonly app: Pick<
      AgentService,
      | "admission"
      | "assertHealthy"
      | "config"
      | "exclusive"
      | "fail"
      | "management"
      | "mcp"
      | "notify"
      | "redact"
      | "remote"
      | "runner"
      | "runs"
      | "sanitize"
      | "settings"
      | "toolConversation"
    >,
  ) {}

  readonly statuses = new Map<string, McpStatus>();

  async disconnect(id: string) {
    this.app.remote.cancel(id);
    await this.app.settings.disconnect(id);
    this.statuses.delete(id);
    this.app.notify();
    return this.app.management();
  }

  server(id: string): McpConfig {
    const server = this.app.settings.snapshot().mcp.find((s) => s.id === id);
    if (!server) throw new AppError(404, "MCP がありません");
    return server;
  }

  private stdio(server: McpConfig) {
    return {
      name: server.name,
      command: server.command,
      args: server.args,
      env: server.env ?? {},
    };
  }

  private async discover(server: McpConfig, id: string, signal?: AbortSignal) {
    if (server.transport === "http")
      return this.app.remote.list(
        server,
        this.app.config.server.origins[0]!,
        signal,
      );
    return (
      (
        await this.app.runner.call(
          id,
          "mcp_list",
          {
            server: this.stdio(server),
            commandSeconds: 30,
          },
          signal,
        )
      ).tools ?? []
    );
  }

  async test(id: string) {
    return this.app.exclusive(async () => {
      this.app.assertHealthy();
      if (this.app.runs.size || this.app.admission.preparingCount)
        throw new AppError(
          409,
          "実行中です。接続テストは応答終了後に行ってください",
        );
      const server = this.server(id);
      if (!server.enabled) throw new AppError(409, "MCP を有効にしてください");
      const workspace = "00000000-0000-4000-8000-000000000001";
      try {
        if (server.transport === "stdio") {
          await this.app.runner.ready();
          await this.app.runner.call(workspace, "init", {});
        }
        const tools = await this.discover(server, workspace);
        this.statuses.set(id, {
          state: "ready",
          message: "接続済み",
          tools,
        });
      } catch {
        this.statuses.set(id, {
          state: "error",
          message: "接続失敗",
          tools: [],
        });
      }
      return this.app.management();
    });
  }

  // A new OAuth login changes authVersion even when the settings revision
  // stays the same. Token refresh within an existing login is still valid.
  checkSettings(settings: Settings) {
    const current = this.app.settings.snapshot();
    if (
      current.revision !== settings.revision ||
      settings.mcp.some(
        (server, index) =>
          server.enabled &&
          server.authVersion !== current.mcp[index]?.authVersion,
      )
    )
      throw new AppError(
        409,
        "MCP の準備中に設定が変更されました。もう一度送信してください",
      );
  }

  async prepare(
    id: string,
    settings: Settings,
    signal: AbortSignal,
    deadline: number,
  ) {
    const extensions: Extension[] = [];
    const statuses = new Map<string, McpStatus>();
    const servers = settings.mcp.filter((s) => s.enabled);
    // A slow server must leave time for the remaining servers.
    for (const [index, server] of servers.entries()) {
      signal.throwIfAborted();
      this.checkSettings(settings);
      const remaining = Math.floor(
        (deadline - performance.now()) / (servers.length - index),
      );
      statuses.set(server.id, {
        state: "error",
        message: "接続失敗",
        tools: [],
      });
      if (remaining <= 0) continue;
      try {
        const bounded = AbortSignal.any([
          signal,
          AbortSignal.timeout(remaining),
        ]);
        const tools = await this.discover(server, id, bounded);
        bounded.throwIfAborted();
        extensions.push(mcpTools(this.app, tools, server, id));
        statuses.set(server.id, {
          state: "ready",
          message: "接続済み",
          tools,
        });
      } catch {
        if (server.transport === "stdio") {
          const confirmed = await this.app.runner.call(id, "cleanup", {}).then(
            (result) => result.cleanup,
            () => false,
          );
          if (!confirmed) {
            this.app.fail();
            throw new AppError(503, "MCP の子プロセス回収を確認できません");
          }
        }
        signal.throwIfAborted();
      }
    }
    return { extensions, statuses };
  }

  async call(
    server: McpConfig,
    id: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    if (server.transport === "stdio" && this.app.runs.get(id)?.command?.running)
      throw new AppError(
        409,
        "先に実行中のコマンドを確認または停止してください",
      );
    try {
      if (server.transport === "stdio") {
        const result = await this.app.runner.call(
          id,
          "mcp_call",
          {
            server: this.stdio(server),
            name,
            args,
            commandSeconds: this.app.runs.get(id)!.limits.commandSeconds,
          },
          signal,
        );
        if (!result.result) throw new Error("Missing MCP result");
        return this.app.sanitize(result.result);
      }
      const result = await this.app.remote.use(
        server,
        this.app.config.server.origins[0]!,
        (client, bounded) =>
          client.callTool({ name, arguments: args }, undefined, {
            signal: bounded,
            timeout: 30000,
          }),
        signal,
      );
      const text = JSON.stringify(this.app.sanitize(result));
      if (Buffer.byteLength(text) > 1024 * 1024)
        throw new Error("MCP result limit");
      return {
        isError: !!result.isError,
        output: [{ type: "text" as const, text }],
      };
    } catch {
      this.statuses.set(server.id, {
        state: "error",
        message: "ツールを実行できません。結果を確認してから再操作してください",
        tools: [],
      });
      return {
        isError: true,
        output: [
          {
            type: "text" as const,
            text: "MCP 呼び出しに失敗しました。外部更新は完了した可能性があります。無条件に再送せず状態を確認してください。",
          },
        ],
      };
    }
  }
}
