// Issue #367: `npm run test:mutation` must only mutate the production files a
// diff actually touches. A full Stryker run over the repo is too slow for the
// daily loop, and running it against files with no covering test only produces
// noise. These tests pin the selection rules and the two paths that must never
// start Stryker: an empty eligible list and `--dry-run`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_STRYKER_MUTATE = process.env.STRYKER_MUTATE;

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

describe("runMutationTesting", () => {
  it("exits 0 with `no eligible files` and never starts Stryker", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn();
    const log = vi.fn();

    const result = runMutationTesting({ files: [], runner, log });

    expect(result.files).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(runner).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join("\n")).toContain("no eligible files");
  });

  it("--dry-run prints the selection and the exact command without spawning", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn();
    const log = vi.fn();

    const result = runMutationTesting({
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

    const result = runMutationTesting({
      files: ["lib/a.ts", "app/b.tsx"],
      runner,
      log,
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

    const result = runMutationTesting({
      files: ["lib/existing.ts"],
      untrackedFiles: ["lib/new-file.ts", "docs/unrelated.md"],
      runner,
      log,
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

    const result = runMutationTesting({ files: ["lib/a.ts"], runner, log });

    expect(result.exitCode).toBe(1);
  });

  it("returns a non-zero exit code when the runner times out without a status", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({
      status: null,
      signal: "SIGTERM",
      error: new Error("ETIMEDOUT"),
    }));
    const log = vi.fn();

    const result = runMutationTesting({ files: ["lib/a.ts"], runner, log });

    expect(result.exitCode).not.toBe(0);
  });

  it("returns a non-zero exit code when the runner fails with an error and no status", async () => {
    const { runMutationTesting } = await import("@/scripts/mutation-diff.mjs");
    const runner = vi.fn(() => ({ error: new Error("spawn ENOENT") }));
    const log = vi.fn();

    const result = runMutationTesting({ files: ["lib/a.ts"], runner, log });

    expect(result.exitCode).not.toBe(0);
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
