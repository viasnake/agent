import { workEnvironment } from "../credentials/work.js";
import { Worktrees } from "./worktrees.js";
import { gitWork } from "./parallel-work.js";
import { candidateKey, gitWorkInput } from "../parallel/state.js";
import { gitReview } from "./git-review.js";
import { gitReviewRequest } from "../storage/git-review.js";
import { constants } from "node:fs";
import {
  lstat,
  mkdtemp,
  rename,
  writeFile,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { OutputBuffer } from "@earendil-works/chord/output";
import { createModels } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import type {
  ToolRegistration,
  ToolExecutionApi,
  ToolDiagnostic,
} from "@earendil-works/pi-durable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { safeRelative } from "../security.js";
import {
  commandPreviewWindow,
  executableOperations,
  maxLongCommandSeconds,
  PROTOCOL_BYTES,
  requestSchema,
} from "./protocol.js";
import type {
  CommandProgress,
  WorkerRequest,
  WorkerResult,
  WorkFile,
} from "./protocol.js";
import { gitIdentity, gitIdentityInput } from "./git-identity.js";

export type WorkerOptions = { root: string; production: boolean };
const fileLimit = 20 * 1024 * 1024;
const mcpServer = z
  .object({
    name: z.string().min(1).max(100),
    command: z.string().startsWith("/"),
    args: z.array(z.string()).max(100),
    env: z.record(z.string(), z.string()).default({}),
  })
  .strict();
export async function assertFileDescriptorPath(
  fd: number,
  expected: string,
): Promise<void> {
  if ((await realpath(`/proc/self/fd/${fd}`)) !== expected)
    throw new Error("File path changed during open");
}
export class Worker {
  private environments = new Set<NodeExecutionEnv>();
  constructor(private options: WorkerOptions) {}
  private workspace(id: string): string {
    return join(
      this.options.root,
      "conversations",
      z.string().uuid().parse(id),
    );
  }
  private env(): Record<string, string> {
    const home = join(this.options.root, "home");
    return {
      PATH: `/opt/agent-node/bin:/opt/agent-python/bin:/usr/local/bin:/usr/bin:/bin:${join(home, ".local", "bin")}`,
      HOME: home,
      TMPDIR: join(this.options.root, "tmp"),
      LANG: "C.UTF-8",
    };
  }
  terminal(): void {
    const environment = this.env();
    const python = this.options.production
      ? "/opt/agent-python/bin/python3"
      : "/usr/bin/python3";
    const helper = fileURLToPath(new URL("./terminal-pty.py", import.meta.url));
    const child = spawn(python, ["-I", "-B", helper], {
      cwd: environment.HOME,
      env: { ...environment, TERM: "xterm-256color", HISTFILE: "/dev/null" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    process.stdin.pipe(child.stdin);
    child.stdout.pipe(process.stdout, { end: false });
    // A shell can exit while the terminal is still sending keystrokes.
    child.stdin.on("error", () => {});
    child.once("error", () => process.exit(1));
    child.once("close", (code) => {
      process.stdin.pause();
      process.stdout.write("", () => process.exit(code ?? 1));
    });
  }
  private async path(
    id: string,
    name: string,
    create = false,
  ): Promise<string> {
    const base = this.workspace(id),
      path = join(base, safeRelative(name));
    if ((await realpath(base)) !== base)
      throw new Error("Workspace was replaced");
    let current = base;
    for (const part of name.split("/").slice(0, -1)) {
      current = join(current, part);
      if (create)
        await mkdir(current).catch((error) => {
          if (error.code !== "EEXIST") throw error;
        });
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error("Unsafe parent path");
    }
    return path;
  }
  async bytes(id: string, name: string, checkOnly = false): Promise<Buffer> {
    const path = await this.path(id, name),
      handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    try {
      await assertFileDescriptorPath(handle.fd, path);
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > fileLimit)
        throw new Error("Expected a bounded regular file");
      // Validate a selected non-image without copying its contents to control.
      if (checkOnly) return Buffer.alloc(0);
      const data = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < data.length) {
        const part = await handle.read(
          data,
          offset,
          data.length - offset,
          offset,
        );
        if (!part.bytesRead) break;
        offset += part.bytesRead;
      }
      const after = await handle.stat();
      if (
        offset !== data.length ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      )
        throw new Error("File changed while reading");
      return data;
    } finally {
      await handle.close();
    }
  }
  private async upload(id: string, name: string, data: Buffer): Promise<void> {
    if (data.length > fileLimit) throw new Error("File too large");
    const path = await this.path(id, name, true);
    const handle = await open(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    ).catch(async (error) => {
      if (error.code !== "EEXIST" || !(await this.bytes(id, name)).equals(data))
        throw error;
      return null;
    });
    if (!handle) return;
    try {
      await assertFileDescriptorPath(handle.fd, path);
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
  }
  private async list(id: string): Promise<WorkerResult> {
    const files: WorkFile[] = [];
    let scanned = 0,
      truncated = false;
    const walk = async (name: string, depth: number): Promise<void> => {
      if (depth > 10 || scanned >= 2000 || files.length >= 200) {
        truncated = true;
        return;
      }
      const path = await this.path(id, name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) return;
      if (info.isFile()) {
        if (info.nlink === 1 && info.size <= fileLimit)
          files.push({ path: name, size: info.size });
        return;
      }
      if (!info.isDirectory()) return;
      // A replaced directory cannot expand the public download namespace.
      if ((await realpath(path)) !== path)
        throw new Error("Output directory changed");
      for (const item of await readdir(path)) {
        if (++scanned > 2000 || files.length >= 200) {
          truncated = true;
          break;
        }
        await walk(`${name}/${item}`, depth + 1).catch(() => {});
      }
    };
    for (const name of ["outputs", "attachments"])
      await walk(name, 0).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    return { files, truncated };
  }
  async cleanup(): Promise<boolean> {
    for (const env of this.environments) await env.cleanup(BACKGROUND_CONTEXT);
    return this.environments.size === 0;
  }
  private async standardTool(
    id: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    longCommand?: CommandProgress,
  ): Promise<WorkerResult> {
    const name = longCommand
        ? "bash"
        : z.enum(["read", "write", "edit", "bash"]).parse(args.name),
      input = z.record(z.string(), z.unknown()).parse(args.args);
    const seconds = z
        .number()
        .positive()
        .max(longCommand ? maxLongCommandSeconds : 300)
        .parse(args.commandSeconds),
      maxBytes = z
        .number()
        .int()
        .positive()
        .max(10485760)
        .parse(args.commandBytes);
    const environment = {
      ...this.env(),
      ...workEnvironment.parse(args.environment ?? {}),
    };
    if (args.sshSocket !== undefined)
      environment.SSH_AUTH_SOCK = z
        .string()
        .regex(/^\/tmp\/agent-ssh-[A-Za-z0-9]+\/socket$/)
        .parse(args.sshSocket);
    const env = new NodeExecutionEnv({
      cwd: this.workspace(id),
      shellPath: "/bin/bash",
      shellEnv: environment,
    });
    this.environments.add(env);
    const context = withAbortSignal(
      AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]),
      BACKGROUND_CONTEXT,
    );
    const output = new OutputBuffer({
        maxBytes: 51200,
        maxLines: 2000,
        retain: "tail",
      }),
      diagnostics: ToolDiagnostic[] = [];
    const preview =
      longCommand &&
      new OutputBuffer({
        maxBytes: commandPreviewWindow,
        maxLines: 4000,
        retain: "tail",
      });
    let published = "";
    const publish = () => {
      if (!preview) return;
      const { text, droppedBytes, droppedLines } = preview.snapshot();
      if (text && text !== published) {
        published = text;
        longCommand?.({
          text,
          truncated: droppedBytes > 0 || droppedLines > 0,
        });
      }
    };
    const updates = preview && setInterval(publish, 500);
    const exec = env.exec.bind(env);
    let bytes = 0;
    env.exec = (command, options, ctx) =>
      exec(
        command,
        {
          ...options,
          inheritEnv: false,
          env: { ...environment, ...options?.env },
          timeout: Math.min(options?.timeout ?? seconds, seconds),
          onOutput: (text, ctx, info) => {
            bytes += Buffer.byteLength(text);
            if (bytes > maxBytes)
              throw new Error("Command output limit reached");
            preview && preview.push(text);
            options?.onOutput?.(text, ctx, info);
          },
        },
        ctx,
      );
    // The four unmodified Pi tools use only this local API surface. No durable state or host capability crosses the UID.
    const local: Pick<
      ToolExecutionApi,
      | "env"
      | "agent"
      | "models"
      | "output"
      | "retainedOutput"
      | "diagnostic"
      | "outputWindow"
    > = {
      env,
      agent: async () => ({
        thinkingLevel: "off",
        extensions: [],
        tools: [],
        callable: [],
        deferred: [],
        sections: [],
      }),
      models: createModels(),
      output: (chunk) => {
        output.push(chunk);
      },
      outputWindow: undefined,
      retainedOutput: () => {
        const value = output.snapshot();
        return {
          text: value.text,
          truncated: value.droppedBytes > 0 || value.droppedLines > 0,
        };
      },
      diagnostic: (value) => diagnostics.push(value),
    };
    const api = new Proxy(local, {
      get: (target, key) => {
        if (key in target) return Reflect.get(target, key);
        throw new Error(`Unsupported standard-tool API: ${String(key)}`);
      },
    }) as ToolExecutionApi;
    try {
      const tool = (
        createCodingTools().tools as readonly ToolRegistration[]
      ).find((tool) => tool.name === name)!;
      const result = await tool.execute(input, api, context);
      if (result.kind !== undefined)
        throw new Error("Standard tools must return a result");
      output.end();
      return {
        result: {
          ...result,
          output: result.output ?? [
            { type: "text", text: output.snapshot().text },
          ],
          diagnostics: [...diagnostics, ...(result.diagnostics ?? [])],
        },
      };
    } catch (error) {
      output.end();
      return {
        result: {
          isError: true,
          output: [
            {
              type: "text",
              text: `${output.snapshot().text}\n${error instanceof Error ? error.message : "Tool failed"}`,
            },
          ],
          diagnostics,
        },
      };
    } finally {
      if (updates) clearInterval(updates);
      publish();
      await env.cleanup(BACKGROUND_CONTEXT);
      this.environments.delete(env);
      if (!(await this.cleanup()))
        throw new Error("Child cleanup was not confirmed");
    }
  }
  private async worktrees(
    id: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<WorkerResult> {
    const operation = z.enum(["plan", "remove"]).parse(args.operation);
    const seconds = z
      .number()
      .positive()
      .max(300)
      .parse(args.commandSeconds ?? 300);
    const maxBytes = z
      .number()
      .int()
      .positive()
      .max(10485760)
      .parse(args.commandBytes ?? 1048576);
    const environment = {
      ...this.env(),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    };
    const env = new NodeExecutionEnv({
      cwd: this.options.root,
      shellEnv: environment,
    });
    this.environments.add(env);
    const bounded = AbortSignal.any([
      signal,
      AbortSignal.timeout(seconds * 1000),
    ]);
    const context = withAbortSignal(bounded, BACKGROUND_CONTEXT);
    let bytes = 0;
    const git = async (argv: string[]) => {
      let output = "";
      const result = await env.exec(
        [
          "/usr/bin/git",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "protocol.allow=never",
          "-c",
          "gc.auto=0",
          ...argv,
        ],
        {
          inheritEnv: false,
          env: environment,
          timeout: seconds,
          onOutput: (text, _ctx, info) => {
            bytes += Buffer.byteLength(text);
            if (bytes > maxBytes) throw new Error("Git output limit exceeded");
            if (info.stream === "stdout") output += text;
          },
        },
        context,
      );
      if (!result.ok || result.value.exitCode !== 0)
        throw new Error("Worktree cleanup failed");
      return output;
    };
    try {
      const worktrees = new Worktrees(this.options.root, id, git, bounded);
      if (operation === "plan")
        return {
          data: JSON.stringify(await worktrees.plan()),
        };
      await worktrees.remove(args.targets);
      return {};
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT);
      this.environments.delete(env);
      if (!(await this.cleanup()))
        throw new Error("Worktree child cleanup was not confirmed");
    }
  }
  private async mcp(
    id: string,
    args: Record<string, unknown>,
    call: boolean,
    signal: AbortSignal,
  ): Promise<WorkerResult> {
    const server = mcpServer.parse(args.server),
      client = new Client({ name: "agent-work", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: server.command,
      args: server.args,
      env: { ...this.env(), ...server.env },
      stderr: "ignore",
      cwd: this.workspace(id),
      maxBufferSize: 1024 * 1024,
    });
    const seconds = z
      .number()
      .positive()
      .max(300)
      .parse(args.commandSeconds ?? 30);
    const stopped = () => {
      void client.close();
    };
    signal.addEventListener("abort", stopped, { once: true });
    const timer = setTimeout(stopped, seconds * 1000);
    try {
      if (signal.aborted) throw new Error("Interrupted");
      await client.connect(transport);
      if (!call) {
        const tools = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined);
          for (const tool of page.tools) {
            tools.push({
              name: tool.name,
              description: tool.description ?? tool.name,
              parameters: tool.inputSchema,
            });
            if (tools.length > 100) throw new Error("MCP tool limit exceeded");
          }
          cursor = page.nextCursor;
        } while (cursor);
        return { tools };
      }
      const result = await client.callTool(
        {
          name: z.string().parse(args.name),
          arguments: z.record(z.string(), z.unknown()).parse(args.args),
        },
        undefined,
        { signal, timeout: seconds * 1000 },
      );
      if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024)
        throw new Error("MCP result exceeds limit");
      return {
        result: {
          isError: !!result.isError,
          output: [{ type: "text", text: JSON.stringify(result) }],
        },
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stopped);
      await client.close();
      if (!(await this.cleanup()))
        throw new Error("MCP cleanup was not confirmed");
    }
  }
  async execute(
    request: WorkerRequest,
    signal: AbortSignal,
    onProgress?: CommandProgress,
  ): Promise<WorkerResult> {
    const { conversationId: id, op, args } = request;
    if (op === "health")
      return {
        uid: process.getuid?.() ?? -1,
        ...(this.options.production
          ? { cgroup: (await readFile("/proc/self/cgroup", "utf8")).trim() }
          : {}),
      };
    if (op === "delete_workspace") {
      const base = this.workspace(id);
      const parent = dirname(base);
      const info = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!info) return {};
      if (info.isSymbolicLink() || (await realpath(parent)) !== parent)
        throw new Error("Workspace parent was replaced");
      // rm unlinks a substituted session symlink; it never follows it into another session.
      await rm(base, { recursive: true, force: true });
      const directory = await open(parent, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      return {};
    }
    for (const name of ["home", "tmp"])
      await mkdir(join(this.options.root, name), {
        recursive: true,
        mode: 0o700,
      });
    if (op === "cleanup") return { cleanup: await this.cleanup() };
    if (op === "git_identity")
      return {
        gitIdentity: await gitIdentity(
          this.env(),
          signal,
          z.object({ input: gitIdentityInput.optional() }).strict().parse(args)
            .input,
        ),
      };
    if (op === "parallel_work")
      return {
        parallelWork: await gitWork(
          this.workspace(id),
          this.env(),
          gitWorkInput.parse(args),
          signal,
        ),
      };
    if (op === "git_review")
      return {
        gitReview: await gitReview(
          this.workspace(id),
          join(this.options.root, "tmp"),
          gitReviewRequest.parse(args),
          signal,
        ),
      };
    if (op === "worktrees") return this.worktrees(id, args, signal);
    if (op === "mcp_list" || op === "mcp_call")
      return this.mcp(id, args, op === "mcp_call", signal);
    if (op === "init") {
      const shared = join(this.options.root, "shared");
      await mkdir(shared, { mode: 0o700 }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        },
      );
      const info = await lstat(shared);
      if (
        !info.isDirectory() ||
        info.uid !== process.getuid?.() ||
        (await realpath(shared)) !== shared
      )
        throw new Error("Shared directory was replaced or has an unsafe owner");
      const base = this.workspace(id);
      await mkdir(base, { recursive: true, mode: 0o700 });
      if ((await realpath(base)) !== base) throw new Error("Unsafe workspace");
      for (const name of ["attachments", "outputs"]) {
        const path = await this.path(id, `${name}/.check`, true);
        if ((await realpath(dirname(path))) !== dirname(path))
          throw new Error("Unsafe workspace directory");
      }
      return {};
    }
    if (op === "tool") return this.standardTool(id, args, signal);
    if (op === "long_command") {
      if (!onProgress) throw new Error("Command progress relay is required");
      return this.standardTool(id, args, signal, onProgress);
    }
    if (op === "list") return this.list(id);
    if (op === "export_patch") {
      const input = z
        .object({ candidate: candidateKey, data: z.base64().max(2200000) })
        .strict()
        .parse(args);
      const name = `outputs/parallel-${input.candidate}/changes.patch`;
      const data = Buffer.from(input.data, "base64");
      const directory = await this.path(
        id,
        name.slice(0, -"/changes.patch".length),
      );
      const tmp = await mkdtemp(join(this.workspace(id), ".patch-export-"));
      try {
        await writeFile(join(tmp, "changes.patch"), data, {
          mode: 0o600,
          flag: "wx",
        });
        try {
          await rename(tmp, directory);
        } catch (error) {
          if (
            !["ENOTEMPTY", "EEXIST"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            )
          )
            throw error;
          if (!(await this.bytes(id, name)).equals(data))
            throw new Error("出力先に別の内容があります");
        }
        return { path: name };
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    }
    const name = safeRelative(z.string().parse(args.path));
    if (op === "download" || op === "read_attachment") {
      if (
        !name.startsWith("attachments/") &&
        !(op === "download" && name.startsWith("outputs/"))
      )
        throw new Error("Invalid transfer path");
      try {
        const checkOnly = op === "read_attachment" && args.checkOnly === true;
        const data = await this.bytes(id, name, checkOnly);
        return checkOnly ? { path: name } : { data: data.toString("base64") };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw error;
      }
    }
    if (op === "upload") {
      if (!name.startsWith("attachments/")) throw new Error("Attachments only");
      await this.upload(
        id,
        name,
        Buffer.from(z.string().parse(args.data), "base64"),
      );
      return { path: name };
    }
    throw new Error("Unsupported operation");
  }
}
export async function serveWorker(options: WorkerOptions): Promise<void> {
  const worker = new Worker(options),
    controllers = new Map<string, AbortController>();
  let buffer = Buffer.alloc(0),
    activeTool = false,
    terminal = false;
  const reply = (value: unknown) => {
    const wire = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(wire) > PROTOCOL_BYTES) process.exit(1);
    process.stdout.write(wire);
  };
  const receive = (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > PROTOCOL_BYTES) process.exit(1);
    let end: number;
    while ((end = buffer.indexOf(10)) >= 0) {
      const line = buffer.subarray(0, end);
      buffer = buffer.subarray(end + 1);
      try {
        const value = JSON.parse(line.toString("utf8"));
        if (value.type === "terminal") {
          if (controllers.size || buffer.length) process.exit(1);
          terminal = true;
          // The relay continues reading from the same stream after handshake.
          process.stdin.removeListener("data", receive);
          worker.terminal();
          return;
        }
        if (value.type === "cancel") {
          controllers.get(z.string().uuid().parse(value.id))?.abort();
          continue;
        }
        const request = requestSchema.parse(value),
          controller = new AbortController();
        const tool = executableOperations.has(request.op);
        if (tool && activeTool) {
          reply({ id: request.id, ok: false, error: "Worker busy" });
          continue;
        }
        if (tool) activeTool = true;
        controllers.set(request.id, controller);
        void worker
          .execute(
            request,
            controller.signal,
            request.op === "long_command"
              ? (progress) => {
                  if (process.stdout.writableLength < 64 * 1024)
                    reply({ id: request.id, progress });
                }
              : undefined,
          )
          .then(
            (result) => reply({ id: request.id, ok: true, result }),
            () =>
              reply({
                id: request.id,
                ok: false,
                error:
                  "Work operation failed; inspect the conversation and files before retrying",
              }),
          )
          .finally(() => {
            controllers.delete(request.id);
            if (tool) activeTool = false;
          });
      } catch {
        process.exit(1);
      }
    }
  };
  process.stdin.on("data", receive);
  await new Promise<void>((resolve) => process.stdin.once("end", resolve));
  if (terminal) return;
  for (const controller of controllers.values()) controller.abort();
  await worker.cleanup();
  process.exit(0);
}
