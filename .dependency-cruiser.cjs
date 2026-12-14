/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "portable-core-no-node",
      comment:
        "src/vrm, src/tools, src/dto, src/write, src/sanitize, src/time, src/units, src/log and src/interaction must run on Cloudflare Workers too: no Node built-ins.",
      severity: "error",
      from: { path: "^src/(vrm|tools|dto|write)/|^src/(sanitize|time|units|log|interaction)\\.ts$" },
      to: { dependencyTypes: ["core"] }
    },
    {
      name: "worker-no-node",
      comment:
        "The Cloudflare Worker (src/worker) runs without nodejs_compat: nothing it reaches may import a Node built-in.",
      severity: "error",
      from: { path: "^src/worker/[^/]+\\.ts$", pathNot: "\\.test\\.ts$" },
      to: { path: "^(node:)?[a-z_]+$", reachable: true }
    },
    {
      name: "portable-core-no-entry-code",
      comment: "The portable core must not import transports, the CLI or the legacy implementation.",
      severity: "error",
      from: { path: "^src/(vrm|dto)/|^src/(sanitize|time|units|log|registry|toolsets|config)\\.ts$" },
      to: { path: "^src/transports/|^src/(cli|bin)\\.ts$" }
    },
    {
      name: "no-test-code-in-src",
      severity: "error",
      from: { path: "^src/", pathNot: "\\.test\\.ts$" },
      to: { path: "^test/" }
    },
    {
      name: "no-dev-deps-in-src",
      severity: "error",
      from: { path: "^src/", pathNot: "\\.test\\.ts$" },
      to: { dependencyTypes: ["npm-dev"] }
    },
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true }
    },
    {
      name: "no-orphans",
      comment:
        "B0 pre-creates the domain endpoint/DTO modules and the time/unit helpers for the B1 agents; they are only imported by tests until B1 fills them. Remove the last four exemptions after B1 integration.",
      severity: "error",
      from: {
        orphan: true,
        pathNot: [
          "\\.d\\.ts$",
          "\\.test\\.ts$",
          "^src/bin\\.ts$",
          "^src/dto/(installations|stats|alarms|diagnostics|dess|reports|widgets|fleet)\\.ts$",
          "^src/vrm/endpoints/(installations|stats|alarms|diagnostics|dess|reports|widgets|fleet)\\.ts$",
          "^src/time\\.ts$",
          "^src/units\\.ts$"
        ]
      },
      to: {}
    }
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"]
    },
    exclude: { path: "\\.test\\.ts$" }
  }
};
