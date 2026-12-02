// Issue #367: `npm run test:mutation` must only mutate the production files a
// diff actually touches. A full Stryker run over the repo is too slow for the
// daily loop, and running it against files with no covering test only produces
// noise. These tests pin the selection rules and the two paths that must never
// start Stryker: an empty eligible list and `--dry-run`.
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_STRYKER_MUTATE = process.env.STRYKER_MUTATE;

describe("gitignore", () => {
  it("ignores Stryker's temp directory so a killed run leaves nothing untracked", () => {
    const result = spawnSync("git", ["check-ignore", "--quiet", ".stryker-tmp/mutant.ts"]);

    expect(result.status).toBe(0);
  });
});

describe("selectMutationFiles", () => {
  it("keeps only .ts/.tsx production files under the eligible directories", async () => {
    const { selectMutationFiles } = await import("@/scripts/mutation-diff.mjs");

    const changed = [
      "app/page.tsx",
      "components/cobalt/Foo.tsx",
      "lib/cobalt/hjem.ts",
      "actions/race.ts",
      "hooks/useThing.ts",
      "lib/nested/deep/file.tsx",
      "lib/foo.test.ts",
      "lib/bar.spec.tsx",
      "__tests__/tools/x.ts",
      "lib/__tests__/helper.ts",
      "app/globals.css",
      "README.md",
      "package.json",
      "package-lock.json",
      "next.config.ts",
      "vitest.config.ts",
      "scripts/mutation-diff.mjs",
      "libfoo/not-eligible.ts",
    ];

    expect(selectMutationFiles(changed)).toEqual([
      "app/page.tsx",
      "components/cobalt/Foo.tsx",
      "lib/cobalt/hjem.ts",
      "actions/race.ts",
      "hooks/useThing.ts",
      "lib/nested/deep/file.tsx",
    ]);
  });

  it("ignores blank lines from git output", async () => {
    const { selectMutationFiles } = await import("@/scripts/mutation-diff.mjs");
    expect(selectMutationFiles(["", "  ", "lib/a.ts"])).toEqual(["lib/a.ts"]);
  });
});

describe("killProcessGroup", () => {
  it("kills the whole process group with SIGKILL, not just the child pid", async () => {
    const { killProcessGroup } = await import("@/scripts/mutation-diff.mjs");
    const kill = vi.fn();

    const killed = killProcessGroup(1234, kill);

    expect(killed).toBe(true);
    expect(kill).toHaveBeenCalledWith(-1234, "SIGKILL");
  });

  it("returns false instead of throwing when the process is already gone", async () => {
    const { killProcessGroup } = await import("@/scripts/mutation-diff.mjs");
    const kill = vi.fn(() => {
      throw new Error("ESRCH");
    });

    expect(killProcessGroup(1234, kill)).toBe(false);
    expect(kill).toHaveBeenCalledWith(-1234, "SIGKILL");
  });

  it("ignores an invalid pid without calling kill", async () => {
    const { killProcessGroup } = await import("@/scripts/mutation-diff.mjs");
    const kill = vi.fn();

    expect(killProcessGroup(0, kill)).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });
});

describe("runMutationTesting", () => {
  it("exits 0 with `no eligible files` and never starts Stryker", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn();
    const log = vi.fn();

    const result = await runMutationTesting({ files: [], runner, log });

    expect(result.files).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(runner).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join("\n")).toContain("no eligible files");
  });

  it("--dry-run prints the selection and the exact command without spawning", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn();
    const log = vi.fn();

    const result = await runMutationTesting({
      files: ["lib/a.ts", "app/b.tsx"],
      dryRun: true,
      runner,
      log,
    });

    const output = log.mock.calls.flat().join("\n");
    expect(runner).not.toHaveBeenCalled();
    expect(output).toContain("lib/a.ts");
    expect(output).toContain("app/b.tsx");
    expect(output).toContain("STRYKER_MUTATE=lib/a.ts,app/b.tsx");
    expect(result.command).toContain("STRYKER_MUTATE=lib/a.ts,app/b.tsx");
  });

  it("passes the selected files to the runner as STRYKER_MUTATE", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();

    const result = await runMutationTesting({
      files: ["lib/a.ts", "app/b.tsx"],
      runner,
      log,
      report: { files: {} },
    });

    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({
        env: expect.objectContaining({ STRYKER_MUTATE: "lib/a.ts,app/b.tsx" }),
      })
    );
    expect(result.exitCode).toBe(0);
  });

  it("also selects new untracked .ts files under lib/ alongside the diff list", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();

    const result = await runMutationTesting({
      files: ["lib/existing.ts"],
      untrackedFiles: ["lib/new-file.ts", "docs/unrelated.md"],
      runner,
      log,
      report: { files: {} },
    });

    expect(result.files).toEqual(["lib/existing.ts", "lib/new-file.ts"]);
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({
        env: expect.objectContaining({
          STRYKER_MUTATE: "lib/existing.ts,lib/new-file.ts",
        }),
      })
    );
  });

  it("propagates a non-zero runner status as the script exit code", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 1 }));
    const log = vi.fn();

    const result = await runMutationTesting({ files: ["lib/a.ts"], runner, log });

    expect(result.exitCode).toBe(1);
  });

  it("returns a non-zero exit code when the runner fails with an error and no status", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ error: new Error("spawn ENOENT") }));
    const log = vi.fn();

    const result = await runMutationTesting({ files: ["lib/a.ts"], runner, log });

    expect(result.exitCode).not.toBe(0);
  });

  it("kills the child's process group and exits non-zero on timeout", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(({ onSpawn }) => {
      onSpawn(1234);
      return new Promise(() => {});
    });
    const killer = vi.fn();
    const exit = vi.fn();
    const log = vi.fn();

    const result = await runMutationTesting({
      files: ["lib/a.ts"],
      runner,
      killer,
      exit,
      log,
      timeoutMs: 10,
    });

    expect(killer).toHaveBeenCalledWith(1234);
    expect(exit).toHaveBeenCalledWith(1);
    expect(result.exitCode).not.toBe(0);
  });

  it("kills the child's process group and exits non-zero on SIGINT", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const signals = new EventEmitter();
    const runner = vi.fn(({ onSpawn }) => {
      onSpawn(1234);
      return new Promise(() => {});
    });
    const killer = vi.fn();
    const exit = vi.fn();
    const log = vi.fn();

    const pending = runMutationTesting({
      files: ["lib/a.ts"],
      runner,
      killer,
      exit,
      log,
      signals,
    });
    signals.emit("SIGINT");
    const result = await pending;

    expect(killer).toHaveBeenCalledWith(1234);
    expect(exit).toHaveBeenCalledWith(130);
    expect(result.exitCode).not.toBe(0);
  });

  it("kills the child's process group and exits non-zero on SIGTERM", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const signals = new EventEmitter();
    const runner = vi.fn(({ onSpawn }) => {
      onSpawn(1234);
      return new Promise(() => {});
    });
    const killer = vi.fn();
    const exit = vi.fn();
    const log = vi.fn();

    const pending = runMutationTesting({
      files: ["lib/a.ts"],
      runner,
      killer,
      exit,
      log,
      signals,
    });
    signals.emit("SIGTERM");
    const result = await pending;

    expect(killer).toHaveBeenCalledWith(1234);
    expect(exit).toHaveBeenCalledWith(143);
    expect(result.exitCode).not.toBe(0);
  });

  it("does not call the killer or exit on a clean run", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const signals = new EventEmitter();
    const runner = vi.fn(({ onSpawn }) => {
      onSpawn(1234);
      return { status: 0 };
    });
    const killer = vi.fn();
    const exit = vi.fn();
    const log = vi.fn();

    const result = await runMutationTesting({
      files: ["lib/a.ts"],
      runner,
      killer,
      exit,
      log,
      signals,
      report: { files: {} },
    });

    expect(killer).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
  });
});

describe("stryker.config.mjs", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (ORIGINAL_STRYKER_MUTATE === undefined) {
      delete process.env.STRYKER_MUTATE;
    } else {
      process.env.STRYKER_MUTATE = ORIGINAL_STRYKER_MUTATE;
    }
    vi.resetModules();
  });

  it("throws a clear error when STRYKER_MUTATE is missing", async () => {
    delete process.env.STRYKER_MUTATE;

    await expect(import("@/stryker.config.mjs")).rejects.toThrow(/STRYKER_MUTATE/);
  });

  it("throws when STRYKER_MUTATE holds only separators and whitespace", async () => {
    process.env.STRYKER_MUTATE = " , , ";

    await expect(import("@/stryker.config.mjs")).rejects.toThrow(/STRYKER_MUTATE/);
  });

  it("wires the vitest runner, json reporter and concurrency 4", async () => {
    process.env.STRYKER_MUTATE = "lib/a.ts";

    const { default: config } = await import("@/stryker.config.mjs");

    expect(config.testRunner).toBe("vitest");
    expect(config.concurrency).toBe(4);
    expect(config.reporters).toContain("clear-text");
    expect(config.reporters).toContain("json");
    expect(config.jsonReporter?.fileName).toBe("reports/mutation/mutation.json");
  });

  it("leaves the break threshold inactive on the option Stryker actually reads", async () => {
    process.env.STRYKER_MUTATE = "lib/a.ts";

    const { default: config } = await import("@/stryker.config.mjs");

    expect(config.thresholds?.break).toBeNull();
    expect((config as Record<string, unknown>).break).toBeUndefined();
  });

  it("reads STRYKER_MUTATE as a trimmed, comma-separated list", async () => {
    process.env.STRYKER_MUTATE = " lib/a.ts , app/b.tsx ";

    const { default: config } = await import("@/stryker.config.mjs");

    expect(config.mutate).toEqual(["lib/a.ts", "app/b.tsx"]);
  });
});

type MutantFixture = {
  file?: string;
  line: number;
  mutatorName: string;
  status?: string;
};

function buildReport(mutants: MutantFixture[]) {
  const files: Record<string, { mutants: Record<string, unknown>[] }> = {};
  mutants.forEach((mutant, index) => {
    const file = mutant.file ?? "lib/foo.ts";
    const fileResult = files[file] ?? { mutants: [] };
    fileResult.mutants.push({
      id: String(index),
      mutatorName: mutant.mutatorName,
      status: mutant.status ?? "Survived",
      location: {
        start: { line: mutant.line, column: 0 },
        end: { line: mutant.line, column: 1 },
      },
    });
    files[file] = fileResult;
  });
  return { files };
}

function diffFor(file: string, hunks: string[]) {
  return [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, ...hunks].join("\n");
}

describe("parseChangedLines", () => {
  it("turns hunk headers into inclusive new-file intervals and ignores pure deletions", async () => {
    const { parseChangedLines } = await import("@/scripts/mutation-diff.mjs");

    const changed = parseChangedLines(
      [
        diffFor("lib/a.ts", ["@@ -10,4 +12,3 @@", " context", "@@ -30,2 +40,2 @@", " context"]),
        diffFor("lib/deleted.ts", ["@@ -10,4 +12,0 @@"]),
      ].join("\n")
    );

    expect(changed.get("lib/a.ts")).toEqual([
      [12, 14],
      [40, 41],
    ]);
    expect(changed.get("lib/deleted.ts") ?? []).toEqual([]);
  });
});

describe("evaluateSurvivors", () => {
  it("blocks on a surviving high-signal mutant on a changed line", async () => {
    const { evaluateSurvivors, parseChangedLines, formatMutationSummary } = await import(
      "@/scripts/mutation-diff.mjs"
    );
    const changedLines = parseChangedLines(
      diffFor("lib/foo.ts", ["@@ -1,0 +10,2 @@", "+const a = 1;", "+const b = 2;"])
    );

    const evaluation = evaluateSurvivors({
      report: buildReport([{ file: "./lib/foo.ts", line: 10, mutatorName: "EqualityOperator" }]),
      changedLines,
    });

    expect(evaluation.exitCode).toBe(1);
    expect(evaluation.relevant).toHaveLength(1);
    expect(evaluation.blocking).toHaveLength(1);
    expect(evaluation.relevant[0]).toMatchObject({
      file: "lib/foo.ts",
      line: 10,
      blocking: true,
    });
    expect(formatMutationSummary(evaluation)).toContain(
      "lib/foo.ts:10 — EqualityOperator BLOCKING"
    );
  });

  it("reports a surviving high-signal mutant on an unchanged line as informational", async () => {
    const { evaluateSurvivors, parseChangedLines, formatMutationSummary } = await import(
      "@/scripts/mutation-diff.mjs"
    );
    const changedLines = parseChangedLines(diffFor("lib/foo.ts", ["@@ -1,0 +10,2 @@"]));

    const evaluation = evaluateSurvivors({
      report: buildReport([{ line: 50, mutatorName: "EqualityOperator" }]),
      changedLines,
    });

    expect(evaluation.exitCode).toBe(0);
    expect(evaluation.survivors).toHaveLength(1);
    expect(evaluation.relevant).toHaveLength(0);
    expect(evaluation.blocking).toHaveLength(0);
    expect(formatMutationSummary(evaluation)).toContain(
      "lib/foo.ts:50 — EqualityOperator informational"
    );
  });

  it("never blocks on a changed line when the mutator is not high-signal", async () => {
    const { evaluateSurvivors, parseChangedLines, formatMutationSummary } = await import(
      "@/scripts/mutation-diff.mjs"
    );
    const changedLines = parseChangedLines(diffFor("lib/foo.ts", ["@@ -1,0 +10,2 @@"]));

    const evaluation = evaluateSurvivors({
      report: buildReport([{ line: 10, mutatorName: "StringLiteral" }]),
      changedLines,
    });

    expect(evaluation.exitCode).toBe(0);
    expect(evaluation.relevant).toHaveLength(1);
    expect(evaluation.blocking).toHaveLength(0);
    expect(formatMutationSummary(evaluation)).toContain(
      "lib/foo.ts:10 — StringLiteral informational"
    );
  });

  it("ignores mutants that did not survive, even on a changed line", async () => {
    const { evaluateSurvivors, parseChangedLines } = await import("@/scripts/mutation-diff.mjs");
    const changedLines = parseChangedLines(diffFor("lib/foo.ts", ["@@ -1,0 +10,2 @@"]));

    const evaluation = evaluateSurvivors({
      report: buildReport([{ line: 10, mutatorName: "EqualityOperator", status: "Killed" }]),
      changedLines,
    });

    expect(evaluation.survivors).toHaveLength(0);
    expect(evaluation.relevant).toHaveLength(0);
    expect(evaluation.exitCode).toBe(0);
  });

  it("exits 0 when there are no relevant survivors", async () => {
    const { evaluateSurvivors, parseChangedLines } = await import("@/scripts/mutation-diff.mjs");
    const changedLines = parseChangedLines(diffFor("lib/foo.ts", ["@@ -1,0 +10,2 @@"]));

    expect(evaluateSurvivors({ report: { files: {} }, changedLines }).exitCode).toBe(0);
    expect(
      evaluateSurvivors({
        report: buildReport([{ line: 99, mutatorName: "EqualityOperator" }]),
        changedLines,
      }).exitCode
    ).toBe(0);
  });
});

describe("runMutationTesting mutation gate", () => {
  it("returns exit 1 and logs BLOCKING when a high-signal survivor sits on a changed line", async () => {
    const { runMutationTesting, parseChangedLines } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();

    const result = await runMutationTesting({
      files: ["lib/foo.ts"],
      runner,
      log,
      report: buildReport([{ line: 10, mutatorName: "EqualityOperator" }]),
      changedLines: parseChangedLines(diffFor("lib/foo.ts", ["@@ -1,0 +10,2 @@"])),
    });

    expect(result.exitCode).toBe(1);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("Mutation survivors: 1 total, 1 relevant to this diff");
    expect(output).toContain("lib/foo.ts:10 — EqualityOperator BLOCKING");
  });

  it("keeps Stryker's own failure code when the run itself failed", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 2 }));
    const log = vi.fn();

    const result = await runMutationTesting({
      files: ["lib/foo.ts"],
      runner,
      log,
      report: { files: {} },
    });

    expect(result.exitCode).toBe(2);
  });
});

describe("mutation gate input integrity", () => {
  it("exits 1 and names the path when a successful run's report cannot be read", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();
    const reportPath = path.join(tmpdir(), "stride-missing-report-does-not-exist.json");

    const result = await runMutationTesting({
      files: ["lib/foo.ts"],
      runner,
      log,
      reportPath,
    });

    expect(result.exitCode).toBe(1);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("mutation report unreadable");
    expect(output).toContain(reportPath);
  });

  it("exits 1 instead of going silently green when the report is corrupt JSON", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();
    const dir = mkdtempSync(path.join(tmpdir(), "stride-mutation-report-"));
    const reportPath = path.join(dir, "mutation.json");
    writeFileSync(reportPath, "{ this is not valid json", "utf8");

    try {
      const result = await runMutationTesting({
        files: ["lib/foo.ts"],
        runner,
        log,
        reportPath,
      });

      expect(result.exitCode).toBe(1);
      const output = log.mock.calls.flat().join("\n");
      expect(output).toContain("mutation report unreadable");
      expect(output).toContain(reportPath);
      expect(output).not.toContain("Mutation survivors");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never reads a stale report after Stryker failed and keeps its exit code", async () => {
    const { runMutationTesting, parseChangedLines } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 2 }));
    const log = vi.fn();
    const readReport = vi.fn(() => buildReport([{ line: 10, mutatorName: "EqualityOperator" }]));

    const result = await runMutationTesting({
      files: ["lib/foo.ts"],
      runner,
      log,
      readReport,
      changedLines: parseChangedLines(diffFor("lib/foo.ts", ["@@ -1,0 +10,2 @@"])),
    });

    expect(result.exitCode).toBe(2);
    expect(readReport).not.toHaveBeenCalled();
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("mutation run failed");
    expect(output).not.toContain("BLOCKING");
    expect(output).not.toContain("Mutation survivors");
  });

  it("exits 1 with a log line instead of throwing when git diff fails", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();

    const result = await runMutationTesting({
      files: ["lib/foo.ts"],
      runner,
      log,
      report: buildReport([{ line: 10, mutatorName: "EqualityOperator" }]),
      readDiff: () => {
        throw new Error("fatal: bad revision 'origin/main'");
      },
    });

    expect(result.exitCode).toBe(1);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("mutation diff unreadable");
    expect(output).toContain("git diff -U0 origin/main");
    expect(output).toContain("fatal: bad revision 'origin/main'");
    expect(output).not.toContain("BLOCKING");
  });
});

describe("runMutationTesting untracked file mutation gate", () => {
  it("blocks a high-signal survivor on line 1 of a new untracked file", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();

    const result = await runMutationTesting({
      files: [],
      untrackedFiles: ["lib/new-file.ts"],
      report: buildReport([{ file: "lib/new-file.ts", line: 1, mutatorName: "EqualityOperator" }]),
      readNewFileLineCount: () => 5,
      readDiff: () => "",
      runner,
      log,
    });

    expect(result.exitCode).toBe(1);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("lib/new-file.ts:1 — EqualityOperator BLOCKING");
  });

  it("treats a survivor outside the new file's line range as informational", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();

    const result = await runMutationTesting({
      files: [],
      untrackedFiles: ["lib/new-file.ts"],
      report: buildReport([{ file: "lib/new-file.ts", line: 6, mutatorName: "EqualityOperator" }]),
      readNewFileLineCount: () => 5,
      readDiff: () => "",
      runner,
      log,
    });

    expect(result.exitCode).toBe(0);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("lib/new-file.ts:6 — EqualityOperator informational");
    expect(output).not.toContain("BLOCKING");
  });

  it("exits 1 and names the file when an untracked file cannot be read", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();

    const result = await runMutationTesting({
      files: [],
      untrackedFiles: ["lib/new-file.ts"],
      report: buildReport([{ file: "lib/new-file.ts", line: 1, mutatorName: "EqualityOperator" }]),
      readNewFileLineCount: () => {
        throw new Error("untracked file unreadable: lib/new-file.ts — ENOENT");
      },
      readDiff: () => "",
      runner,
      log,
    });

    expect(result.exitCode).toBe(1);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("mutation diff unreadable");
    expect(output).toContain("lib/new-file.ts");
    expect(output).not.toContain("git diff -U0");
    expect(output).not.toContain("BLOCKING");
  });
});

describe("runMutationTesting real git diff failure", () => {
  it("exits 1 with a log line instead of throwing when the real reader fails", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ status: 0 }));
    const log = vi.fn();

    const result = await runMutationTesting({
      files: ["lib/foo.ts"],
      base: "origin/does-not-exist",
      report: buildReport([{ line: 1, mutatorName: "EqualityOperator" }]),
      runner,
      log,
    });

    expect(result.exitCode).toBe(1);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("mutation diff unreadable");
    expect(output).toContain("origin/does-not-exist");
    expect(output).not.toContain("BLOCKING");
  });
});

describe("readFileLineCount", () => {
  it("counts every line when the file does not end with a newline", async () => {
    const { readFileLineCount } = await import("@/scripts/mutation-diff.mjs");
    const dir = mkdtempSync(path.join(tmpdir(), "stride-line-count-"));
    const filePath = path.join(dir, "new.ts");
    writeFileSync(filePath, "const a = 1;\nconst b = 2;\nconst c = 3;", "utf8");

    try {
      expect(readFileLineCount(filePath)).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws an error that names the file when the path cannot be read", async () => {
    const { readFileLineCount } = await import("@/scripts/mutation-diff.mjs");
    const missing = path.join(tmpdir(), "stride-missing-new-file-does-not-exist.ts");

    expect(() => readFileLineCount(missing)).toThrow("untracked file unreadable");
    expect(() => readFileLineCount(missing)).toThrow(missing);
  });
});

describe("newFileIntervals", () => {
  it("maps each untracked file to a whole-file interval using the injected line count", async () => {
    const { newFileIntervals } = await import("@/scripts/mutation-diff.mjs");
    const lineCountOf = vi.fn(() => 5);

    const intervals = newFileIntervals(["./lib/new-file.ts"], lineCountOf);

    expect(intervals.get("lib/new-file.ts")).toEqual([[1, 5]]);
    expect(lineCountOf).toHaveBeenCalledWith("lib/new-file.ts");
  });
});

describe("mutation gate defaults", () => {
  it("pins the default report path and base branch", async () => {
    const { MUTATION_REPORT_PATH, DEFAULT_BASE } = await import("@/scripts/mutation-diff.mjs");

    expect(MUTATION_REPORT_PATH).toBe("reports/mutation/mutation.json");
    expect(DEFAULT_BASE).toBe("origin/main");
  });

  it("readMutationReport reads a valid report from disk", async () => {
    const { readMutationReport } = await import("@/scripts/mutation-diff.mjs");
    const dir = mkdtempSync(path.join(tmpdir(), "stride-valid-report-"));
    const reportPath = path.join(dir, "mutation.json");
    const report = { files: { "lib/foo.ts": { mutants: [] } } };
    writeFileSync(reportPath, JSON.stringify(report), "utf8");

    try {
      expect(readMutationReport(reportPath)).toEqual(report);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("readUnifiedDiff returns a string for a valid base", async () => {
    const { readUnifiedDiff } = await import("@/scripts/mutation-diff.mjs");

    expect(typeof readUnifiedDiff("HEAD")).toBe("string");
  });
});
