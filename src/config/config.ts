import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isIP } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readInstallation } from "./installation.js";
import { z } from "zod";
import { parse } from "yaml";
import { DEFAULT_LIMITS } from "../sessions/state.js";

const schema = z
  .object({
    schemaVersion: z.literal(2),
    dataRoot: z
      .string()
      .regex(/^\/[a-zA-Z0-9_./-]+$/)
      .refine((path) => resolve(path) === path && path !== "/"),
    server: z.object({
      host: z
        .string()
        .refine((value) => isIP(value) !== 0)
        .default("0.0.0.0"),
      // Work-side preview servers may use loopback ports 3000-3999.
      port: z
        .number()
        .int()
        .min(1)
        .max(65535)
        .refine(
          (port) => port < 3000 || port > 3999,
          "Web port overlaps work-side preview ports",
        )
        .default(8080),
      origins: z.array(z.string().url()).min(1),
    }),
  })
  .strict();
export type Config = z.infer<typeof schema> & {
  instructions: string;
  limits: typeof DEFAULT_LIMITS;
};
export function isLocalOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.origin === origin &&
      ["http:", "https:"].includes(url.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}
export async function loadConfig(path: string): Promise<Config> {
  const config = schema.parse(parse(await readFile(path, "utf8")));
  if (!config.server.origins.every(isLocalOrigin))
    throw new Error("Only loopback browser origins are supported");
  return { ...config, instructions: "", limits: { ...DEFAULT_LIMITS } };
}
export async function checkDataRoot(config: Config): Promise<void> {
  const installation = await readInstallation();
  if (
    config.dataRoot !== installation.dataRoot ||
    process.getuid?.() !== installation.controlUid
  )
    throw new Error(
      "Configuration does not match the installed data root or control identity",
    );
  await promisify(execFile)(
    "/opt/agent-python/bin/python3",
    ["-I", "-B", "/opt/agent/install/system.py", "check"],
    { timeout: 15000 },
  );
}
