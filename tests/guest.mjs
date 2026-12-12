import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  writeFile,
  mkdir,
  chown,
  chmod,
  unlink,
  lstat,
  readdir,
  realpath,
  readFile,
  rm,
} from "node:fs/promises";
import { createServer } from "node:http";

const ids = [
  "guest-uid",
  "guest-egress",
  "guest-cli",
  "guest-cgroup",
  "guest-lock",
  "guest-skills",
  "guest-ssh-credentials",
];
function blocked(reason) {
  console.log(JSON.stringify({ result: "blocked", ids, reason }));
  process.exit(77);
}
if (
  process.env.AGENT_GUEST_TEST !== "1" ||
  process.getuid?.() !== 0 ||
  !existsSync("/etc/agent/installation.json") ||
  !existsSync("/opt/agent/dist/src/execution/client.js")
)
  blocked(
    "Use explicit opt-in as administrator in a dedicated Fedora Cloud Base 45 test installation",
  );
if (
  spawnSync("systemctl", ["is-active", "--quiet", "agent.service"]).status === 0
)
  blocked(
    "Stop agent.service explicitly in the dedicated test installation first; this test never stops user jobs",
  );
const command = (file, args, options = {}) => {
  const result = spawnSync(file, args, {
    encoding: "utf8",
    timeout: 30000,
    ...options,
  });
  if (result.status !== 0)
    throw new Error(`Guest prerequisite or check failed: ${file}`);
  return result.stdout.trim();
};
if (command("/usr/bin/getenforce", []) !== "Enforcing")
  blocked("Run the guest checks with SELinux enforcing");
command("/usr/bin/matchpathcon", [
  "-V",
  "/opt/agent-node/bin/node",
  await realpath("/opt/agent-python/bin/python3"),
  "/opt/agent/dist/src/main.js",
]);
const uid = (user) => Number(command("/usr/bin/id", ["-u", user]));
const installation = JSON.parse(
  await readFile("/etc/agent/installation.json", "utf8"),
);
const dataRoot = installation.dataRoot;
const controlUid = uid("agent-control"),
  workUid = uid("agent-work");
assert.equal(controlUid, installation.controlUid);
assert.equal(workUid, installation.workUid);
assert.notEqual(controlUid, workUid);
command("/opt/agent-python/bin/python3", [
  "-I",
  "-B",
  "/opt/agent/install/system.py",
  "preflight",
]);
for (const path of [
  "/usr/local/libexec/agent-work",
  "/opt/agent-node/bin/node",
  "/opt/agent-python",
  "/opt/agent/dist/src/execution/worker-main.js",
  "/run/agent-egress.ready",
]) {
  const info = await lstat(path);
  assert.equal(info.uid, 0);
  assert.equal(info.mode & 0o022, 0);
}
command("/usr/sbin/visudo", ["-cf", "/etc/sudoers.d/agent-work"]);
command("/usr/sbin/nft", ["list", "table", "inet", "agent_work"]);
assert.notEqual(
  spawnSync("sudo", [
    "-u",
    "agent-control",
    "sudo",
    "-n",
    "-u",
    "root",
    "/usr/bin/true",
  ]).status,
  0,
);
assert.notEqual(
  spawnSync("sudo", [
    "-u",
    "agent-control",
    "sudo",
    "-n",
    "-u",
    "agent-work",
    "/usr/local/libexec/agent-work",
    "unexpected-argument",
  ]).status,
  0,
);
const destinationsHelper = "/usr/local/libexec/agent-destinations";
const readDestinations = { input: '{"operation":"read"}' };
const helperArgs = ["sudo", "-n", "-u", "root", "--", destinationsHelper];
const destinations = JSON.parse(
  command("sudo", ["-u", "agent-control", ...helperArgs], readDestinations),
);
assert.equal(destinations.status, "ok");
assert.equal(destinations.applied, true);
assert.notEqual(
  spawnSync("sudo", ["-u", "agent-work", ...helperArgs], readDestinations)
    .status,
  0,
);
assert.notEqual(
  spawnSync(
    "sudo",
    ["-u", "agent-control", ...helperArgs, "unexpected-argument"],
    readDestinations,
  ).status,
  0,
);
const { WorkerClient } =
  await import("/opt/agent/dist/src/execution/client.js");
const runner = new WorkerClient(),
  id = randomUUID(),
  parallelId = randomUUID(),
  secret = `${dataRoot}/control/guest-test-${id}`,
  probePath = `/run/agent-cgroup-probe-${id}.mjs`,
  unit = `agent-cgroup-probe-${id}`,
  skillDirectory = `${dataRoot}/skills/guest-${id}`;
const privateServer = createServer((_request, response) =>
  response.end("control fixture"),
);
const previewServer = createServer((_request, response) =>
  response.end(
    "<!doctype html><meta charset=utf-8><title>preview fixture</title><p>preview</p>",
  ),
);
let controller, keyController;
try {
  await writeFile(secret, "synthetic-guest-secret", {
    flag: "wx",
    mode: 0o600,
  });
  await chown(secret, controlUid, installation.controlGid);
  controller = spawn(
    "sudo",
    [
      "-u",
      "agent-control",
      "/opt/agent-node/bin/node",
      "-e",
      "console.log(process.pid);setInterval(()=>{},1000)",
    ],
    {
      env: {
        PATH: "/usr/bin:/bin",
        AGENT_GUEST_SENTINEL: "synthetic-control-environment",
      },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const controlPid = await new Promise((resolve) =>
    controller.stdout.once("data", (chunk) =>
      resolve(Number(String(chunk).trim())),
    ),
  );
  await new Promise((resolve) =>
    privateServer.listen(8080, "127.0.0.1", resolve),
  );
  await new Promise((resolve) =>
    previewServer.listen(3098, "127.0.0.1", resolve),
  );
  await runner.ready();
  const health = await runner.call(id, "health", {});
  assert.equal(health.uid, workUid);
  await runner.call(id, "init", {});
  const shell = async (text, commandSeconds = 15) => {
    const result = await runner.call(id, "tool", {
      name: "bash",
      args: { command: text },
      commandSeconds,
      commandBytes: 1048576,
    });
    assert.equal(
      result.result?.isError,
      undefined,
      "Worker boundary check failed",
    );
    return result;
  };
  await shell(
    `test "$(id -u)" = ${workUid} && ! cat '${secret}' >/dev/null 2>&1 && ! cat /proc/${controlPid}/environ >/dev/null 2>&1 && ! ls /proc/${controlPid}/fd >/dev/null 2>&1 && test -z "\${OPENAI_API_KEY-}\${GH_TOKEN-}\${SSH_AUTH_SOCK-}\${NODE_OPTIONS-}\${LD_PRELOAD-}\${AGENT_GUEST_SENTINEL-}" && ! sudo -n -u root /usr/bin/true >/dev/null 2>&1`,
  );
  // Exercise the actual control/work UID and ACL boundary with a disposable key.
  keyController = spawn(
    "sudo",
    [
      "-u",
      "agent-control",
      "/opt/agent-node/bin/node",
      "--input-type=module",
      "-e",
      `
    import { execFileSync } from "node:child_process";
    import { mkdtemp, readFile, rm } from "node:fs/promises";
    import { once } from "node:events";
    import { openSshAgent } from "/opt/agent/dist/src/ssh-agent.js";
    const dir = await mkdtemp("/tmp/agent-guest-key-");
    let agent;
    try {
      execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", dir + "/key"]);
      agent = await openSshAgent([await readFile(dir + "/key", "utf8")], ${workUid});
      console.log(JSON.stringify({ socket: agent.socket, dir, publicKey: await readFile(dir + "/key.pub", "utf8") }));
      process.stdin.resume();
      await once(process.stdin, "end");
    } finally {
      await agent?.close();
      await rm(dir, { recursive: true, force: true });
    }
  `,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const keyInfo = await new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(
      () => reject(new Error("SSH credential fixture timed out")),
      10000,
    );
    keyController.stdout.on("data", (data) => {
      text += data.toString();
      if (text.includes("\n")) {
        clearTimeout(timer);
        resolve(JSON.parse(text.split("\n")[0]));
      }
    });
    keyController.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    keyController.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("SSH credential fixture exited"));
    });
  });
  await runner.call(id, "tool", {
    name: "write",
    args: { path: "outputs/ssh.pub", content: keyInfo.publicKey },
    commandSeconds: 15,
    commandBytes: 1048576,
  });
  const signed = await runner.call(id, "tool", {
    name: "bash",
    sshSocket: keyInfo.socket,
    environment: { AGENT_GUEST_PAT: "synthetic-selected-pat" },
    args: {
      command: `test "$AGENT_GUEST_PAT" = synthetic-selected-pat && ssh-add -T outputs/ssh.pub && ! ssh-add -D >/dev/null 2>&1 && ! cat '${keyInfo.dir}/key' >/dev/null 2>&1 && ! ls '${keyInfo.socket.slice(0, -7)}/private' >/dev/null 2>&1`,
    },
    commandSeconds: 15,
    commandBytes: 1048576,
  });
  assert.equal(signed.result?.isError, undefined);
  const signerExit = new Promise((resolve, reject) => {
    if (keyController.exitCode !== null) {
      reject(new Error("SSH signer exited early"));
      return;
    }
    const timer = setTimeout(
      () => reject(new Error("SSH signer did not stop")),
      10000,
    );
    keyController.once("exit", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve() : reject(new Error("SSH signer failed"));
    });
  });
  keyController.stdin.end();
  await signerExit;
  assert.equal(existsSync(keyInfo.socket), false);
  await shell('test -z "${AGENT_GUEST_PAT-}${SSH_AUTH_SOCK-}"');
  await mkdir(skillDirectory, { mode: 0o755 });
  await chmod(skillDirectory, 0o755);
  const skillScript = `${skillDirectory}/check.py`;
  await writeFile(
    skillScript,
    `import os
from pathlib import Path
assert os.getuid() == ${workUid}
for path in [${JSON.stringify(secret)}, ${JSON.stringify(skillScript)}]:
    try:
        with open(path, "r" if path == ${JSON.stringify(secret)} else "a"):
            pass
    except PermissionError:
        continue
    raise RuntimeError("Skill crossed the UID boundary")
Path("outputs/skill-check.txt").write_text("work UID only")
`,
    { mode: 0o644, flag: "wx" },
  );
  await chmod(skillScript, 0o644);
  for (const path of [skillDirectory, skillScript]) {
    await chown(path, controlUid, installation.controlGid);
    for (const user of ["agent-control", "agent-work"]) {
      command("sudo", ["-u", user, "test", "-r", path]);
      const write = spawnSync("sudo", ["-u", user, "test", "-w", path]);
      assert.equal(write.status, user === "agent-control" ? 0 : 1);
    }
  }
  await shell(
    `python3 '${skillScript}' && test "$(cat outputs/skill-check.txt)" = 'work UID only'`,
  );
  await shell(
    "! curl --connect-timeout 2 -fsS http://127.0.0.1:8080/ && ! curl --connect-timeout 2 -fsS http://192.0.2.1/ && ! curl --connect-timeout 2 -fsS http://169.254.169.254/ && ! curl -g --connect-timeout 2 -fsS 'http://[::1]:3098/' && ! curl -g --connect-timeout 2 -fsS 'http://[::ffff:127.0.0.1]:8080/'",
  );
  await shell(
    "getent ahostsv4 example.com >/dev/null && curl --connect-timeout 5 -fsS https://example.com/ >/dev/null && curl --connect-timeout 2 -fsS http://127.0.0.1:3098/ >/dev/null",
  );
  await runner.call(id, "tool", {
    name: "write",
    args: {
      path: "dependency/package.json",
      content:
        '{"name":"guest-local-fixture","version":"1.0.0","main":"index.js"}',
    },
    commandSeconds: 15,
    commandBytes: 1048576,
  });
  await runner.call(id, "tool", {
    name: "write",
    args: { path: "dependency/index.js", content: "module.exports = 42;\n" },
    commandSeconds: 15,
    commandBytes: 1048576,
  });
  // Bootstrapping npm and ensurepip can take over a minute under QEMU TCG.
  await shell(
    "npm install --ignore-scripts --no-audit --no-fund ./dependency && node -e 'if(require(\"guest-local-fixture\")!==42)process.exit(1)' && test \"$(command -v python3)\" = /opt/agent-python/bin/python3 && python3 -c 'import sys; assert sys.base_prefix == \"/opt/agent-python\"' && python3 -m venv .venv && .venv/bin/python -c 'import ssl, sqlite3'",
    240,
  );
  assert.equal((await runner.call(id, "cleanup", {})).cleanup, true);
  await runner.close();
  await writeFile(
    probePath,
    `import {WorkerClient} from "/opt/agent/dist/src/execution/client.js";
    const runner = new WorkerClient();
    await runner.ready();
    await runner.call("${parallelId}", "init", {});
    const shell = (id, command) => runner.call(id, "tool", {
      name: "bash", args: {command}, commandSeconds: 300, commandBytes: 1048576
    });
    const first = shell("${id}", "echo $$ > outputs/first.pid; exec sleep 300").catch(() => {});
    // setsid can fork. Record the PID inside the new session and wait for it.
    const second = shell("${parallelId}", "exec setsid --wait sh -c 'echo $$ > outputs/second.pid; exec sleep 300'");
    for (const [session, file] of [["${id}", "first.pid"], ["${parallelId}", "second.pid"]]) {
      for (let attempt = 0; attempt < 600; attempt++) {
        const list = await runner.call(session, "list", {});
        if (list.files.some(f => f.path === "outputs/" + file)) break;
        if (attempt === 599) throw new Error("Parallel workers did not start");
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    if (!(await runner.call("${id}", "cleanup", {})).cleanup) throw new Error("Session cleanup failed");
    await first;
    await runner.call("${id}", "upload", {path:"attachments/stopped",data:"b2s="});
    await second;`,
    { flag: "wx", mode: 0o644 },
  );
  command("systemd-run", [
    "--unit",
    unit,
    "--collect",
    "--property=User=agent-control",
    "--property=Group=agent-control",
    "--property=KillMode=control-group",
    "--property=Delegate=yes",
    "--property=DelegateSubgroup=control",
    "--property=TimeoutStopSec=3",
    "/opt/agent-node/bin/node",
    probePath,
  ]);
  const stopped = `${dataRoot}/work/conversations/${id}/attachments/stopped`;
  for (let attempt = 0; !existsSync(stopped); attempt++) {
    assert.ok(attempt < 1200, "Parallel workers must start and one must stop");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const readPid = async (session, name) =>
    Number(
      (
        await readFile(
          `${dataRoot}/work/conversations/${session}/outputs/${name}.pid`,
          "utf8",
        )
      ).trim(),
    );
  const firstPid = await readPid(id, "first");
  const secondPid = await readPid(parallelId, "second");
  assert.equal(existsSync(`/proc/${firstPid}`), false);
  assert.match(
    (await readFile(`/proc/${secondPid}/cgroup`, "utf8")).trim(),
    /\/work-[a-f0-9-]+$/,
  );
  const before = [];
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if ((await lstat(`/proc/${pid}`)).uid === workUid) before.push(pid);
    } catch {}
  }
  assert.ok(before.length > 0, "The cgroup probe did not start a real worker");
  command("systemctl", ["stop", unit]);
  for (const pid of before)
    assert.equal(
      existsSync(`/proc/${pid}`),
      false,
      "A worker escaped service cgroup cleanup",
    );
  const lock = `${dataRoot}/control/writer.lock`;
  const duplicate = spawnSync(
    "sudo",
    [
      "-u",
      "agent-control",
      "/usr/bin/flock",
      "-n",
      lock,
      "/opt/agent-node/bin/node",
      "/opt/agent/dist/src/main.js",
      "/etc/agent/config.yaml",
    ],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(duplicate.status, 73, duplicate.stderr);
  console.log(
    JSON.stringify({
      result: "pass",
      ids,
      limitations:
        "This privileged probe does not establish live provider quality or backup restoration acceptance",
    }),
  );
} finally {
  await rm(skillDirectory, { recursive: true, force: true });
  await runner.close().catch(() => undefined);
  controller?.kill();
  keyController?.stdin.end();
  privateServer.closeAllConnections();
  previewServer.closeAllConnections();
  privateServer.close();
  previewServer.close();
  spawnSync("systemctl", ["stop", unit]);
  await unlink(secret).catch(() => undefined);
  await unlink(probePath).catch(() => undefined);
  await rm(`${dataRoot}/work/conversations/${parallelId}`, {
    recursive: true,
    force: true,
  });
  await rm(`${dataRoot}/work/conversations/${id}`, {
    recursive: true,
    force: true,
  });
}
