import type { ConversationId } from "@earendil-works/pi-durable";
import { AppError } from "../security.js";
import { WorkerCleanupError } from "./client.js";
import { maxLongCommandSeconds } from "./protocol.js";
import type { CommandProgress } from "./protocol.js";
import {
  findCommand,
  LongCommand,
  redactCommandPreview,
} from "./long-command.js";
import { openSshAgent } from "../credentials/ssh-agent.js";
import { readInstallation } from "../config/installation.js";
import type { Active } from "../sessions/run-state.js";
import type { AgentService } from "../app.js";

export class SessionCommands {
  constructor(
    private readonly app: Pick<
      AgentService,
      | "fail"
      | "notify"
      | "options"
      | "runner"
      | "runs"
      | "sanitize"
      | "settings"
      | "toolConversation"
    >,
  ) {}

  async call(
    piId: ConversationId,
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ) {
    const id = await this.app.toolConversation(piId);
    const active = this.app.runs.get(id)!;
    if (active.command?.running)
      throw new AppError(
        409,
        "先に実行中のコマンドを確認または停止してください",
      );
    return this.runWorkspaceTool(
      active,
      name,
      args,
      AbortSignal.any([
        ...(signal ? [signal] : []),
        active.controller.signal,
        AbortSignal.timeout(active.limits.commandSeconds * 1000),
      ]),
      active.limits.commandSeconds,
    );
  }

  private async runWorkspaceTool(
    active: Active,
    name: string,
    args: unknown,
    signal: AbortSignal,
    commandSeconds: number,
    onProgress?: CommandProgress,
  ) {
    const { id, piId, credentials } = active;
    let signer: Awaited<ReturnType<typeof openSshAgent>> | undefined;
    try {
      if (name === "bash" && credentials.keys.length) {
        const workUid = this.app.options.runner
          ? process.getuid!()
          : (await readInstallation()).workUid;
        signer = await openSshAgent(credentials.keys, workUid, signal);
        active.signers.add(signer);
      }
      signal?.throwIfAborted();
      await this.app.toolConversation(piId);
      const result = await this.app.runner.call(
        id,
        onProgress ? "long_command" : "tool",
        {
          name,
          args,
          ...(name === "bash"
            ? { environment: credentials.env, sshSocket: signer?.socket }
            : {}),
          commandSeconds,
          commandBytes: active.limits.commandBytes,
        },
        signal,
        onProgress,
      );
      if (!result.result) throw new Error("Missing worker result");
      return this.app.sanitize(result.result);
    } finally {
      if (signer) {
        try {
          await signer.close();
        } catch (error) {
          this.app.fail();
          throw new WorkerCleanupError("SSH signer cleanup failed", {
            cause: error,
          });
        } finally {
          active.signers.delete(signer);
        }
      }
    }
  }

  async start(
    piId: ConversationId,
    args: { command: string; timeout?: number },
    signal?: AbortSignal,
  ) {
    const id = await this.app.toolConversation(piId);
    const active = this.app.runs.get(id)!;
    signal?.throwIfAborted();
    if (active.command?.running)
      throw new AppError(
        409,
        "先に実行中のコマンドを確認または停止してください",
      );
    const seconds = Math.min(
      maxLongCommandSeconds,
      active.limits.runSeconds,
      args.timeout ?? Infinity,
    );
    const command = new LongCommand(
      (bounded, progress) =>
        this.runWorkspaceTool(
          active,
          "bash",
          { command: args.command },
          bounded,
          seconds,
          progress,
        ),
      active.controller.signal,
      seconds * 1000,
      (preview) => redactCommandPreview(preview, this.app.settings.secrets()),
      () => this.app.notify(id),
      (error) => {
        if (!(error instanceof WorkerCleanupError)) return false;
        this.app.fail();
        return true;
      },
    );
    active.command = command;
    this.app.notify(id);
    await command.wait(750, signal);
    return command.snapshot();
  }

  async check(
    piId: ConversationId,
    commandId: string,
    waitMs: number,
    signal?: AbortSignal,
  ) {
    const id = await this.app.toolConversation(piId);
    const command = findCommand(this.app.runs.get(id)?.command, commandId);
    await command.wait(waitMs, signal);
    return command.snapshot();
  }

  async stop(piId: ConversationId, commandId: string, signal?: AbortSignal) {
    const id = await this.app.toolConversation(piId);
    const command = findCommand(this.app.runs.get(id)?.command, commandId);
    signal?.throwIfAborted();
    await command.stop();
    return command.snapshot();
  }
}
