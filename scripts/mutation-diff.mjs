// Issue #367: diff-scoped mutation testing.
//
// A full Stryker run over the repo is too slow for the daily loop, so this
// script mutates only the production files a diff touches. The selection is a
// pure function and the runner is injectable so the tests can prove that an
// empty selection (`no eligible files`) and `--dry-run` never start Stryker.
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ELIGIBLE_DIRECTORIES = ["app", "components", "lib", "actions", "hooks"];
const ELIGIBLE_EXTENSIONS = [".ts", ".tsx"];
const DEFAULT_BASE = "origin/main";

function isEligible(filePath) {
  const normalized = filePath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "__tests__")) return false;
  if (/\.(test|spec)\.[^/]+$/.test(normalized)) return false;
  if (!ELIGIBLE_EXTENSIONS.includes(path.extname(normalized))) return false;
  return ELIGIBLE_DIRECTORIES.some((directory) => normalized.startsWith(`${directory}/`));
}

/**
 * Reduce `git diff --name-only` output to the files Stryker should mutate.
 * @param {string[]} changedFiles
 * @returns {string[]}
 */
export function selectMutationFiles(changedFiles) {
  return changedFiles
    .map((file) => file.trim())
    .filter((file) => file.length > 0)
    .filter(isEligible);
}

/**
 * @param {string} base
 * @returns {string[]}
 */
export function readGitDiff(base) {
  const output = execFileSync("git", ["diff", "--name-only", base], { encoding: "utf8" });
  return output.split("\n");
}

/**
 * New files are untracked until someone commits them, so `git diff` never
 * lists them — an issue run that creates a file would otherwise mutate nothing.
 * @returns {string[]}
 */
export function readUntrackedFiles() {
  const output = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
    encoding: "utf8",
  });
  return output.split("\n");
}

const STRYKER_TIMEOUT_MS = 900_000;

function spawnStryker({ env, onSpawn }) {
  // Spawn asynchronously, detached into its own process group. spawnSync would
  // block the event loop, so no signal handler could run while Stryker was
  // active and Ctrl-C would only kill this wrapper.
  const child = spawn("npx", ["stryker", "run"], {
    env,
    stdio: "inherit",
    detached: true,
    shell: process.platform === "win32",
  });
  if (child.pid) onSpawn(child.pid);
  return new Promise((resolve) => {
    child.once("exit", (status, signal) => resolve({ status, signal }));
    child.once("error", (error) => resolve({ status: null, error }));
  });
}

/**
 * Kill the child's whole process group, not just the direct `npx` child, so a
 * timeout or a SIGINT/SIGTERM handled by this wrapper does not leave Stryker's
 * node process running as an orphan. Returns false when the group is already
 * gone instead of throwing.
 * @param {number} pid
 * @param {(pid: number, signal: string) => void} [kill]
 * @returns {boolean}
 */
export function killProcessGroup(pid, kill = (target, signal) => process.kill(target, signal)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {object} [options]
 * @param {string} [options.base]
 * @param {string[]} [options.files] Precomputed changed files (tests inject this).
 * @param {string[]} [options.untrackedFiles] Precomputed untracked files (tests inject this).
 * @param {boolean} [options.dryRun]
 * @param {(payload: { files: string[], env: NodeJS.ProcessEnv, command: string, onSpawn: (pid: number) => void }) => unknown} [options.runner]
 * @param {(pid: number) => void} [options.killer]
 * @param {(message: string) => void} [options.log]
 * @param {number} [options.timeoutMs]
 * @param {(code: number) => void} [options.exit]
 * @param {{ on: Function, off: Function }} [options.signals]
 * @returns {Promise<{ files: string[], exitCode: number, command: string | null }>}
 */
export async function runMutationTesting({
  base = DEFAULT_BASE,
  files,
  untrackedFiles,
  dryRun = false,
  runner = spawnStryker,
  killer = killProcessGroup,
  log = (message) => console.log(message),
  timeoutMs = STRYKER_TIMEOUT_MS,
  exit = (code) => process.exit(code),
  signals = process,
} = {}) {
  const changedFiles = files ?? readGitDiff(base);
  // When tests inject the diff list they own the whole selection, so only reach
  // into git for untracked files when the caller did not.
  const newFiles = untrackedFiles ?? (files === undefined ? readUntrackedFiles() : []);
  const eligible = selectMutationFiles([...changedFiles, ...newFiles]);

  if (eligible.length === 0) {
    log("no eligible files");
    return { files: [], exitCode: 0, command: null };
  }

  const mutateList = eligible.join(",");
  const env = { ...process.env, STRYKER_MUTATE: mutateList };
  const command = `STRYKER_MUTATE=${mutateList} npx stryker run`;

  if (dryRun) {
    log(`Selected files:\n${eligible.join("\n")}`);
    log(`Command: ${command}`);
    return { files: eligible, exitCode: 0, command };
  }

  let childPid = null;
  const onSpawn = (pid) => {
    childPid = Number.isInteger(pid) && pid > 0 ? pid : null;
  };

  const result = await new Promise((resolve) => {
    let settled = false;
    let timer;

    const cleanup = () => {
      clearTimeout(timer);
      signals.off("SIGINT", onSigint);
      signals.off("SIGTERM", onSigterm);
    };

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const stop = (signal, code) => {
      if (settled) return;
      if (childPid) killer(childPid);
      finish({ status: null, signal });
      exit(code);
    };

    const onSigint = () => stop("SIGINT", 130);
    const onSigterm = () => stop("SIGTERM", 143);
    const onTimeout = () => stop("SIGKILL", 1);

    signals.on("SIGINT", onSigint);
    signals.on("SIGTERM", onSigterm);
    timer = setTimeout(onTimeout, timeoutMs);

    (async () => {
      try {
        finish(await runner({ files: eligible, env, command, onSpawn }));
      } catch (error) {
        finish({ status: null, error });
      }
    })();
  });

  return { files: eligible, exitCode: result?.status ?? 1, command };
}

async function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const base = argv.find((argument) => !argument.startsWith("--")) ?? DEFAULT_BASE;
  const { exitCode } = await runMutationTesting({ base, dryRun });
  process.exitCode = exitCode;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
