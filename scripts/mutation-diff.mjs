// Issue #367: diff-scoped mutation testing.
//
// A full Stryker run over the repo is too slow for the daily loop, so this
// script mutates only the production files a diff touches. The selection is a
// pure function and the runner is injectable so the tests can prove that an
// empty selection (`no eligible files`) and `--dry-run` never start Stryker.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ELIGIBLE_DIRECTORIES = ["app", "components", "lib", "actions", "hooks"];
const ELIGIBLE_EXTENSIONS = [".ts", ".tsx"];
export const DEFAULT_BASE = "origin/main";
export const MUTATION_REPORT_PATH = "reports/mutation/mutation.json";

// A survivor only proves the new code is untested when it could hide a real
// behaviour change. These mutators rewrite control flow or boolean logic, so a
// survivor on a changed line means a branch this diff introduced is unverified.
// Everything else (strings, numbers, method calls) is reported for information
// but never blocks.
export const HIGH_SIGNAL_MUTATORS = new Set([
  "ConditionalExpression",
  "EqualityOperator",
  "LogicalOperator",
  "BooleanLiteral",
  "BlockStatement",
]);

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
 * Report keys and git paths both point at the repo root but spell it
 * differently (`./lib/a.ts` vs `lib/a.ts`, `b/lib/a.ts` on patch headers).
 * Normalise to a forward-slash path without a leading `./`.
 * @param {string} filePath
 * @returns {string}
 */
function normalizeFilePath(filePath) {
  return filePath.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function parsePatchFilePath(rawPath) {
  const withoutPrefix = rawPath.startsWith("b/") ? rawPath.slice(2) : rawPath;
  return normalizeFilePath(withoutPrefix);
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse `git diff -U0` into the new-file line ranges the diff touches.
 * A `+c,d` hunk covers lines `c` through `c + d - 1`; `d = 0` is a pure
 * deletion, so it adds no interval and can never match a mutant.
 * @param {string} diffText
 * @returns {Map<string, Array<[number, number]>>}
 */
export function parseChangedLines(diffText) {
  /** @type {Map<string, Array<[number, number]>>} */
  const changedLines = new Map();
  if (!diffText) return changedLines;

  let currentFile = null;
  for (const rawLine of diffText.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.startsWith("+++ ")) {
      const patchPath = line.slice(4).trim();
      currentFile = patchPath === "/dev/null" ? null : parsePatchFilePath(patchPath);
      continue;
    }

    const hunk = HUNK_HEADER.exec(line);
    if (!hunk || currentFile === null) continue;

    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count === 0) continue;

    const intervals = changedLines.get(currentFile) ?? [];
    intervals.push([start, start + count - 1]);
    changedLines.set(currentFile, intervals);
  }

  for (const intervals of changedLines.values()) {
    intervals.sort((left, right) => left[0] - right[0]);
  }
  return changedLines;
}

/**
 * A new file has no diff hunks, so mutating it would otherwise never produce a
 * relevant interval. Treat the whole file as changed by reading its line count
 * from disk — no intent-to-add, so the git index stays untouched.
 * @param {string} filePath
 * @returns {number}
 */
export function readFileLineCount(filePath) {
  let content;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`untracked file unreadable: ${filePath} — ${errorReason(error)}`);
  }
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length;
}

/**
 * Turn untracked files into whole-file changed intervals `[1, lineCount]`.
 * @param {string[]} files
 * @param {(filePath: string) => number} lineCountOf
 * @returns {Map<string, Array<[number, number]>>}
 */
export function newFileIntervals(files, lineCountOf) {
  /** @type {Map<string, Array<[number, number]>>} */
  const intervals = new Map();
  for (const file of files) {
    const normalized = normalizeFilePath(file);
    if (normalized.length === 0) continue;
    intervals.set(normalized, [[1, lineCountOf(normalized)]]);
  }
  return intervals;
}

function intervalsFor(changedLines, file) {
  if (!changedLines) return undefined;
  return changedLines instanceof Map ? changedLines.get(file) : changedLines[file];
}

function isOnChangedLine(intervals, line) {
  if (!intervals) return false;
  return intervals.some(([start, end]) => line >= start && line <= end);
}

function countSurvivors(report) {
  let total = 0;
  for (const file of Object.values(report?.files ?? {})) {
    for (const mutant of file?.mutants ?? []) {
      if (mutant.status === "Survived") total += 1;
    }
  }
  return total;
}

/**
 * Cross a Stryker json report with the line intervals this diff changed.
 * Pure: no report file, git or Stryker access, so tests can pass fixtures.
 * A mutant is *relevant* when it survived, its file was changed, and its start
 * line falls inside one of that file's changed intervals. It *blocks* only when
 * its mutator is in the high-signal set; every other survivor is informational.
 * @param {object} options
 * @param {{ files?: Record<string, { mutants?: Array<object> }> }} [options.report]
 * @param {Map<string, Array<[number, number]>> | Record<string, Array<[number, number]>>} [options.changedLines]
 * @returns {{
 *   survivors: Array<object>,
 *   relevant: Array<object>,
 *   blocking: Array<object>,
 *   exitCode: number,
 * }}
 */
export function evaluateSurvivors({ report, changedLines } = {}) {
  const survivors = [];

  for (const [fileKey, fileReport] of Object.entries(report?.files ?? {})) {
    const file = normalizeFilePath(fileKey);
    const intervals = intervalsFor(changedLines, file);

    for (const mutant of fileReport?.mutants ?? []) {
      if (mutant.status !== "Survived") continue;

      const line = mutant.location?.start?.line;
      if (!Number.isInteger(line)) continue;

      const relevant = isOnChangedLine(intervals, line);
      const highSignal = HIGH_SIGNAL_MUTATORS.has(mutant.mutatorName);
      survivors.push({
        file,
        line,
        mutatorName: mutant.mutatorName,
        relevant,
        blocking: relevant && highSignal,
      });
    }
  }

  const relevant = survivors.filter((survivor) => survivor.relevant);
  relevant.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
  const blocking = relevant.filter((survivor) => survivor.blocking);

  return {
    survivors,
    relevant,
    blocking,
    exitCode: blocking.length > 0 ? 1 : 0,
  };
}

/**
 * @param {{ survivors: Array<object>, relevant: Array<object> }} evaluation
 * @returns {string}
 */
export function formatMutationSummary({ survivors, relevant }) {
  const lines = [
    `Mutation survivors: ${survivors.length} total, ${relevant.length} relevant to this diff`,
  ];
  const sorted = [...survivors].sort(
    (left, right) => left.file.localeCompare(right.file) || left.line - right.line
  );
  for (const survivor of sorted) {
    const marker = survivor.blocking ? "BLOCKING" : "informational";
    lines.push(`${survivor.file}:${survivor.line} — ${survivor.mutatorName} ${marker}`);
  }
  return lines.join("\n");
}

function errorReason(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A successful Stryker run always writes the json report. If the report is
 * missing or corrupt the gate has no input, so it must throw instead of
 * pretending there were zero survivors.
 * @param {string} reportPath
 * @returns {{ files: Record<string, { mutants?: Array<object> }> }}
 */
export function readMutationReport(reportPath = MUTATION_REPORT_PATH) {
  try {
    return JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (error) {
    throw new Error(`mutation report unreadable: ${reportPath} — ${errorReason(error)}`);
  }
}

/**
 * @param {string} base
 * @returns {string}
 */
export function readUnifiedDiff(base) {
  return execFileSync("git", ["diff", "-U0", base], { encoding: "utf8" });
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
 * @param {string} [options.reportPath]
 * @param {{ files?: Record<string, { mutants?: Array<object> }> }} [options.report] Precomputed report (tests inject this).
 * @param {Map<string, Array<[number, number]>> | Record<string, Array<[number, number]>>} [options.changedLines] Precomputed changed lines (tests inject this).
 * @param {(reportPath: string) => { files?: Record<string, { mutants?: Array<object> }> }} [options.readReport]
 * @param {(base: string) => string} [options.readDiff]
 * @param {(filePath: string) => number} [options.readNewFileLineCount]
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
  reportPath = MUTATION_REPORT_PATH,
  report,
  changedLines,
  readReport = readMutationReport,
  readDiff = readUnifiedDiff,
  readNewFileLineCount = readFileLineCount,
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

  const strykerExitCode = result?.status ?? 1;

  // A failed Stryker run keeps its own code, and its conclusion must never be
  // drawn from a report a previous run left behind. Do not even read it.
  if (strykerExitCode !== 0) {
    log(`mutation run failed: stryker exited with code ${strykerExitCode}`);
    return { files: eligible, exitCode: strykerExitCode, command };
  }

  let survivorsReport;
  try {
    survivorsReport = report ?? readReport(reportPath);
  } catch (error) {
    const reason = errorReason(error);
    const message = reason.startsWith("mutation report unreadable:")
      ? reason
      : `mutation report unreadable: ${reportPath} — ${reason}`;
    log(message);
    return { files: eligible, exitCode: 1, command };
  }

  let changedLineMap = changedLines;
  if (changedLineMap === undefined) {
    if (countSurvivors(survivorsReport) > 0) {
      try {
        changedLineMap = parseChangedLines(readDiff(base));
      } catch (error) {
        log(`mutation diff unreadable: git diff -U0 ${base} — ${errorReason(error)}`);
        return { files: eligible, exitCode: 1, command };
      }
      try {
        for (const [file, intervals] of newFileIntervals(
          selectMutationFiles(newFiles),
          readNewFileLineCount
        )) {
          const existing = changedLineMap.get(file) ?? [];
          changedLineMap.set(file, [...existing, ...intervals]);
        }
      } catch (error) {
        log(`mutation diff unreadable: ${errorReason(error)}`);
        return { files: eligible, exitCode: 1, command };
      }
    } else {
      changedLineMap = new Map();
    }
  }

  const evaluation = evaluateSurvivors({ report: survivorsReport, changedLines: changedLineMap });
  log(formatMutationSummary(evaluation));

  // A survivor only changes the exit code when it sits on a line this diff
  // changed and belongs to the high-signal set.
  return { files: eligible, exitCode: evaluation.exitCode, command };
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
