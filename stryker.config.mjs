// Issue #367: Stryker configuration for diff-scoped mutation testing.
//
// `scripts/mutation-diff.mjs` sets STRYKER_MUTATE to the comma-separated list of
// production files the diff touches, so a run only ever mutates those files.
// `thresholds.break: null` keeps the run informational: a surviving mutant is a
// finding, not a PR blocker (no CI threshold is wired up). Stryker reads the
// break threshold from `thresholds.break`, not a top-level `break` option.
const mutate = (process.env.STRYKER_MUTATE ?? "")
  .split(",")
  .map((file) => file.trim())
  .filter((file) => file.length > 0);

if (mutate.length === 0) {
  throw new Error(
    "STRYKER_MUTATE is empty: diff-scoped mutation testing needs an explicit file list. " +
      "Run `npm run test:mutation` to select files from the diff, or set STRYKER_MUTATE."
  );
}

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  mutate,
  thresholds: { break: null },
  concurrency: 4,
  reporters: ["clear-text", "json"],
  jsonReporter: {
    fileName: "reports/mutation/mutation.json",
  },
};
