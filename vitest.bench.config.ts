/**
 * Vitest configuration for the benchmarks (npm run bench): only test/bench/*.bench.ts, one file at
 * a time, no coverage. Standalone rather than merged with vitest.config.ts, because merging
 * concatenates the include lists and would run the whole suite. See test/bench/benchmarks.bench.ts.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/bench/**/*.bench.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 60_000
  }
});
