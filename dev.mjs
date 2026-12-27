import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const IS_WINDOWS = process.platform === "win32";
const USE_COLOR = Boolean(process.env.WT_SESSION || process.env.TERM_PROGRAM);
const RESET = "\x1b[0m";
const DB_CONTAINER_NAME = "webhook-gw-db";
const REPO_ROOT = path.dirname(fileURLToPath(import.meta.url));

const SERVICES = [
  { name: "api", args: ["--prefix", "api", "run", "dev:api"], color: "\x1b[36m" },
  { name: "worker", args: ["--prefix", "api", "run", "dev:worker"], color: "\x1b[33m" },
  { name: "web", args: ["--prefix", "web", "run", "dev"], color: "\x1b[35m" },
];

function formatPrefix(label, color) {
  const tag = `[${label}]`;
  return USE_COLOR ? `${color}${tag}${RESET}` : tag;
}

function logDev(message, isError = false) {
  const stream = isError ? process.stderr : process.stdout;
  const prefix = formatPrefix("dev", isError ? "\x1b[31m" : "\x1b[90m");
  stream.write(`${prefix} ${message}\n`);
}

function warnIfDbNotRunning() {
  const result = spawnSync(
    "docker",
    ["ps", "--filter", `name=${DB_CONTAINER_NAME}`, "--filter", "status=running", "--format", "{{.Names}}"],
    { encoding: "utf8", windowsHide: true, timeout: 5000 }
  );

  if (result.error) {
    logDev(
      `Warning: could not run "docker ps" to check ${DB_CONTAINER_NAME} (${result.error.message}).`,
      true
    );
    return;
  }

  if (result.status !== 0) {
    const detail = (result.stderr || "").trim();
    logDev(
      `Warning: "docker ps" exited with code ${result.status}; could not verify ${DB_CONTAINER_NAME} is running.${detail ? ` ${detail}` : ""}`,
      true
    );
    return;
  }

  const runningNames = (result.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (!runningNames.includes(DB_CONTAINER_NAME)) {
    logDev(
      `Warning: container "${DB_CONTAINER_NAME}" is not running. Start Postgres before sending events.`,
      true
    );
  }
}

function killChildTree(entry) {
  if (entry.exited || !entry.child.pid) {
    return Promise.resolve();
  }

  const pid = entry.child.pid;

  if (IS_WINDOWS) {
    return new Promise((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });

      const timer = setTimeout(resolve, 5000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };

      killer.once("close", done);
      killer.once("error", done);
    });
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch (err) {
    if (err && err.code !== "ESRCH") {
      logDev(`Failed to signal ${entry.name} (pid=${pid}): ${err.message}`, true);
    }
  }
  return Promise.resolve();
}

function attachPrefixedStream(stream, prefix, target, interfaces) {
  if (!stream) {
    return;
  }

  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  rl.on("line", (line) => {
    target.write(`${prefix} ${line}\n`);
  });
  interfaces.push(rl);
}

warnIfDbNotRunning();

const entries = [];
const readlineInterfaces = [];
let shuttingDown = false;

async function shutdown(reason, exitCode) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  logDev(`${reason}. Shutting down all services...`, exitCode !== 0);

  await Promise.all(entries.map((entry) => killChildTree(entry)));

  for (const rl of readlineInterfaces) {
    rl.close();
  }

  process.exit(exitCode);
}

for (const svc of SERVICES) {
  const command = IS_WINDOWS ? "cmd.exe" : "npm";
  const args = IS_WINDOWS ? ["/d", "/c", "npm", ...svc.args] : svc.args;

  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    // On Windows, detached: true sets DETACHED_PROCESS which breaks stdio pipe inheritance
    // for grandchildren (npm/node) launched via cmd.exe; taskkill /T handles tree teardown.
    // On POSIX, detached: true creates a process group for process.kill(-pid, "SIGTERM").
    detached: !IS_WINDOWS,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const entry = { name: svc.name, child, exited: false };
  entries.push(entry);

  const prefix = formatPrefix(svc.name, svc.color);
  attachPrefixedStream(child.stdout, prefix, process.stdout, readlineInterfaces);
  attachPrefixedStream(child.stderr, prefix, process.stderr, readlineInterfaces);

  child.once("error", (err) => {
    entry.exited = true;
    if (!shuttingDown) {
      void shutdown(`${svc.name} failed to start (${err.message})`, 1);
    }
  });

  child.once("exit", (code, signal) => {
    entry.exited = true;
    if (!shuttingDown) {
      const detail = signal ? `signal=${signal}` : `code=${code ?? "null"}`;
      const exitCode = typeof code === "number" && code !== 0 ? code : 1;
      void shutdown(`${svc.name} exited unexpectedly (${detail})`, exitCode);
    }
  });
}

process.on("SIGINT", () => {
  void shutdown("Received SIGINT", 0);
});

process.on("SIGTERM", () => {
  void shutdown("Received SIGTERM", 0);
});
