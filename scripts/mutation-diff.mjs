// Issue #367: diff-scoped mutation testing.
//
// A full Stryker run over the repo is too slow for the daily loop, so this
// script mutates only the production files a diff touches. The selection is a
// pure function and the runner is injectable so the tests can prove that an
// empty selection (`no eligible files`) and `--dry-run` never start Stryker.
import { execFileSync, spawnSync } from "node:child_process";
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

function spawnStryker({ env }) {
  return spawnSync("npx", ["stryker", "run"], {
    env,
    stdio: "inherit",
    timeout: STRYKER_TIMEOUT_MS,
    shell: process.platform === "win32",
  });
}

/**
 * @param {object} [options]
 * @param {string} [options.base]
 * @param {string[]} [options.files] Precomputed changed files (tests inject this).
 * @param {string[]} [options.untrackedFiles] Precomputed untracked files (tests inject this).
 * @param {boolean} [options.dryRun]
 * @param {(payload: { files: string[], env: NodeJS.ProcessEnv, command: string }) => unknown} [options.runner]
 * @param {(message: string) => void} [options.log]
 */
export function runMutationTesting({
  base = DEFAULT_BASE,
  files,
  untrackedFiles,
  dryRun = false,
  runner = spawnStryker,
  log = (message) => console.log(message),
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

  const result = runner({ files: eligible, env, command });
  return { files: eligible, exitCode: result?.status ?? 1, command };
}

function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const base = argv.find((argument) => !argument.startsWith("--")) ?? DEFAULT_BASE;
  const { exitCode } = runMutationTesting({ base, dryRun });
  process.exitCode = exitCode;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
