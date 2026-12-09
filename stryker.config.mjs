/**
 * Mutation testing. Run `npm run test:mutation` for a full run (slow; nightly on CI) or
 * `npm run test:mutation:incremental` to re-test only mutants touched since the last run.
 *
 * Not mutated:
 * - src/bin.ts: one-line executable shim.
 * - scripts/widget-canary.ts: shim that wires the unit- and mutation-tested canary logic in
 *   src/vrm/endpoints/widgets.ts to the live demo account; excluded from coverage for the same reason.
 * - src/tools/**: declarative tool definitions (names, titles, descriptions, schemas). Every literal
 *   there is pinned by the toolsnap test (test/__toolsnaps__), so string mutants would only measure
 *   the snapshot. Logic belongs in src/dto and src/vrm/endpoints, which are mutated.
 */
export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.mutation.config.ts" },
  coverageAnalysis: "perTest",
  ignoreStatic: true,
  mutate: [
    "src/**/*.ts",
    "scripts/**/*.ts",
    "!src/**/*.test.ts",
    "!src/bin.ts",
    "!scripts/widget-canary.ts",
    "!src/tools/**"
  ],
  incremental: false,
  incrementalFile: "reports/stryker-incremental.json",
  thresholds: { high: 95, low: 90, break: 90 },
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: { fileName: "reports/mutation/index.html" },
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  tempDirName: ".stryker-tmp",
  cleanTempDir: "always",
  concurrency: 4,
  timeoutMS: 20000
};
