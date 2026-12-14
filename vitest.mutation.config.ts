/**
 * Vitest configuration for Stryker. Same as vitest.config.ts minus the packaged-binary e2e suite,
 * which builds dist/ and spawns child processes: it cannot observe in-process mutants, so it only
 * slows every mutant down. Coverage of those paths comes from the in-process tests. Also
 * excluded: the generated-docs freshness check (test/docs-generated.test.ts), which compares
 * committed files and takes seconds per run; the generators' logic is unit-tested in
 * test/scripts/, and those tests must kill the mutants on their own. Also the repository hygiene
 * scanners (test/hygiene.test.ts): they read source files as text, and Stryker's instrumented
 * copies contain its own runtime switch (process.env.__STRYKER_ACTIVE_MUTANT__), which the
 * scanners rightly reject; a text scan cannot kill a behavioural mutant anyway.
 *
 * Also left out for that reason: test/source-text.test.ts and test/packaging.test.ts, which parse
 * src/config.ts as text (the sandbox holds the instrumented copy). Both check files and metadata,
 * not behaviour; the logic they rely on is unit-tested elsewhere. And test/routes-used.test.ts and
 * test/write-gate-source.test.ts, which look for route ids and calls in the sources; the
 * instrumented copy wraps every literal.
 *
 * Reporters are pinned: on CI Vitest otherwise adds its github-actions reporter, which appends a job
 * summary on every Stryker test run and overflows GitHub's 1 MB step-summary limit.
 */
import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config.js";

export default mergeConfig(
  base,
  defineConfig({
    test: {
      reporters: ["dot"],
      exclude: [
        "test/e2e/**",
        "test/docs-generated.test.ts",
        "test/hygiene.test.ts",
        "test/source-text.test.ts",
        "test/packaging.test.ts",
        "test/routes-used.test.ts",
        "test/write-gate-source.test.ts",
        "node_modules/**"
      ]
    }
  })
);
