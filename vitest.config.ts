import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts", "scripts/**/*.ts"],
      // bin.ts is the one-line executable shim (it only calls runCli from src/cli.ts, which is fully
      // covered). It is exercised end to end by test/e2e/stdio.test.ts in a child process, where v8
      // coverage cannot be collected. scripts/widget-canary.ts is the same kind of shim: it only
      // wires runWidgetCanary/canaryExitCode (src/vrm/endpoints/widgets.ts, unit- and
      // mutation-tested) to the live demo account, and runs in the scheduled live-smoke job.
      exclude: ["src/**/*.test.ts", "src/bin.ts", "scripts/widget-canary.ts"],
      // The whole codebase is covered; keep it that way (never lower these).
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100
      }
    }
  }
});
