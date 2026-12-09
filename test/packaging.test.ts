/**
 * Distribution metadata stays valid and consistent. One release touches six files that describe
 * the same package (package.json, src/version.ts, server.json, manifest.json,
 * gemini-extension.json, Dockerfile); a mismatch is only noticed by users after publishing, so it
 * is caught here instead:
 * - server.json validates against a pinned copy of the official MCP Registry schema
 * - names and versions agree everywhere
 * - every environment variable a package file sets is one src/config.ts actually reads
 * - the VRM token is marked secret or sensitive wherever a client can collect it
 * - the "unofficial, not affiliated with Victron Energy" notice is on every listing
 * - the container image runs as a non-root user from digest-pinned base images
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { MCP_NAME, PACKAGE_NAME, VERSION } from "../src/version.js";

const ROOT = join(import.meta.dirname, "..");
const text = (file: string) => readFileSync(join(ROOT, file), "utf8");
const json = (file: string): unknown => JSON.parse(text(file));

/** sha256 of spec/schemas/server.schema.json as downloaded on 2026-12-07 from its $id URL. */
const REGISTRY_SCHEMA_SHA256 = "3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0";
const REGISTRY_SCHEMA_URL = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";

const PackageJson = z.object({
  name: z.string(),
  version: z.string(),
  mcpName: z.string(),
  engines: z.object({ node: z.string() }),
  bin: z.record(z.string(), z.string()),
  repository: z.object({ url: z.string() })
});
const EnvVar = z.object({ name: z.string(), isSecret: z.boolean().optional() });
const ServerJson = z.object({
  $schema: z.string(),
  name: z.string(),
  title: z.string(),
  description: z.string(),
  version: z.string(),
  repository: z.object({ url: z.string(), source: z.string() }),
  packages: z.array(
    z.object({
      registryType: z.string(),
      identifier: z.string(),
      version: z.string(),
      transport: z.object({ type: z.string() }),
      environmentVariables: z.array(EnvVar)
    })
  )
});
const Manifest = z.object({
  manifest_version: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  long_description: z.string(),
  repository: z.object({ url: z.string() }),
  privacy_policies: z.array(z.string()),
  compatibility: z.object({ runtimes: z.object({ node: z.string() }) }),
  server: z.object({
    type: z.literal("node"),
    entry_point: z.string(),
    mcp_config: z.object({ command: z.string(), args: z.array(z.string()), env: z.record(z.string(), z.string()) })
  }),
  user_config: z.record(z.string(), z.object({ type: z.string(), sensitive: z.boolean().optional() }))
});
const GeminiExtension = z.object({
  name: z.string(),
  version: z.string(),
  description: z.string(),
  mcpServers: z.record(z.string(), z.object({ command: z.string(), args: z.array(z.string()) })),
  settings: z.array(z.object({ name: z.string(), envVar: z.string(), sensitive: z.boolean() }))
});
const Glama = z.object({ $schema: z.string(), maintainers: z.array(z.string()).min(1) });

const pkg = PackageJson.parse(json("package.json"));
const serverRaw = json("server.json");
const server = ServerJson.parse(serverRaw);
const manifest = Manifest.parse(json("manifest.json"));
const gemini = GeminiExtension.parse(json("gemini-extension.json"));
const glama = Glama.parse(json("glama.json"));
const dockerfile = text("Dockerfile");

/** The environment variable names src/config.ts reads: the keys of its EnvSchema object. */
function configEnvNames(source: string): string[] {
  const block = /const EnvSchema = z\.object\(\{\n([\s\S]*?)\n\}\);/.exec(source)?.[1];
  if (block === undefined) throw new Error("EnvSchema not found in src/config.ts");
  return Array.from(block.matchAll(/^ {2}([A-Z][A-Z0-9_]*):/gm), (match) => match[1] as string);
}
const CONFIG_ENV = configEnvNames(text("src/config.ts"));

const registrySchema = text("spec/schemas/server.schema.json");
const ajv = new Ajv({ allErrors: true, strict: false });
ajv.addFormat("uri", (value: string) => URL.canParse(value));
const validateServer = ajv.compile(JSON.parse(registrySchema) as object);

/** "https://github.com/gimi-q/victron-vrm-mcp" from any of the spellings package files use. */
const normaliseRepo = (url: string) => url.replace(/^git\+/, "").replace(/\.git$/, "");
const NOT_AFFILIATED = /\bunofficial\b[\s\S]*\bnot affiliated with\b[\s\S]*\bVictron Energy\b/i;

describe("server.json (official MCP Registry)", () => {
  it("validates against the pinned registry schema", () => {
    expect(createHash("sha256").update(registrySchema).digest("hex")).toBe(REGISTRY_SCHEMA_SHA256);
    expect((JSON.parse(registrySchema) as { $id: string }).$id).toBe(REGISTRY_SCHEMA_URL);
    expect(server.$schema).toBe(REGISTRY_SCHEMA_URL);
    expect(validateServer(serverRaw), ajv.errorsText(validateServer.errors)).toBe(true);
  });

  it("the validator is live: it rejects what the registry rejects", () => {
    const invalid = [
      { ...server, description: "x".repeat(101) },
      { ...server, name: "victron-vrm-mcp" },
      { ...server, repository: { ...server.repository, url: "not a url" } }
    ];
    for (const candidate of invalid) expect(validateServer(candidate)).toBe(false);
  });

  it("publishes the scoped npm package over stdio under the package's mcpName", () => {
    expect(server.name).toBe(pkg.mcpName);
    expect(server.name).toBe(MCP_NAME);
    const npm = server.packages.filter((entry) => entry.registryType === "npm");
    expect(npm).toHaveLength(1);
    expect(npm[0]).toMatchObject({ identifier: pkg.name, transport: { type: "stdio" } });
    expect(pkg.name).toBe(PACKAGE_NAME);
  });

  it("marks VRM_TOKEN as a secret and every other variable as not secret", () => {
    for (const entry of server.packages) {
      const secrets = entry.environmentVariables.filter((env) => env.isSecret === true).map((env) => env.name);
      expect(secrets).toEqual(["VRM_TOKEN"]);
    }
  });
});

describe("names, versions and repository agree across package files", () => {
  it("has one version everywhere", () => {
    const versions = {
      "src/version.ts": VERSION,
      "server.json": server.version,
      "server.json packages": [...new Set(server.packages.map((entry) => entry.version))].join(","),
      "manifest.json": manifest.version,
      "gemini-extension.json": gemini.version,
      "Dockerfile ARG VERSION": /^ARG VERSION=(\S+)$/m.exec(dockerfile)?.[1]
    };
    for (const [file, version] of Object.entries(versions)) expect(version, file).toBe(pkg.version);
  });

  it("points every listing at the same repository, whose owner maintains the Glama listing", () => {
    const repo = normaliseRepo(pkg.repository.url);
    expect(repo).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+$/);
    expect(server.repository).toEqual({ url: repo, source: "github" });
    expect(manifest.repository.url).toBe(repo);
    expect(dockerfile).toContain(`org.opencontainers.image.source="${repo}"`);
    expect(glama.maintainers).toContain(new URL(repo).pathname.split("/")[1]);
  });

  it("carries the unofficial notice on every listing description", () => {
    for (const [where, description] of Object.entries({
      "server.json description": server.description,
      "manifest.json description": manifest.description,
      "manifest.json long_description": manifest.long_description,
      "gemini-extension.json description": gemini.description,
      "Dockerfile image description": /org\.opencontainers\.image\.description="([^"]+)"/.exec(dockerfile)?.[1] ?? ""
    })) {
      expect(description, where).toMatch(NOT_AFFILIATED);
    }
  });
});

describe("environment variables", () => {
  it("reads the variable list from src/config.ts", () => {
    expect(CONFIG_ENV).toEqual(expect.arrayContaining(["VRM_TOKEN", "VRM_DEMO", "VRM_TOOLSETS", "MCP_TRANSPORT"]));
    expect(new Set(CONFIG_ENV).size).toBe(CONFIG_ENV.length);
    expect(() => configEnvNames("const Other = z.object({\n});")).toThrow(/EnvSchema not found/);
  });

  it("sets only variables the server reads", () => {
    const used = {
      "server.json": server.packages.flatMap((entry) => entry.environmentVariables.map((env) => env.name)),
      "manifest.json": Object.keys(manifest.server.mcp_config.env),
      "gemini-extension.json": gemini.settings.map((setting) => setting.envVar)
    };
    for (const [file, names] of Object.entries(used)) {
      expect(names, file).toEqual(["VRM_TOKEN", "VRM_DEMO", "VRM_TOOLSETS", "VRM_ALLOWED_SITES"]);
      expect(
        names.filter((name) => !CONFIG_ENV.includes(name)),
        file
      ).toEqual([]);
      expect(names, file).toContain("VRM_TOKEN");
    }
  });
});

describe("manifest.json (.mcpb bundle)", () => {
  it("runs the package binary with node", () => {
    expect(manifest.server.entry_point).toBe(pkg.bin["vrm-mcp"]);
    expect(manifest.server.mcp_config.command).toBe("node");
    expect(manifest.server.mcp_config.args).toEqual([`\${__dirname}/${manifest.server.entry_point}`]);
  });

  it("maps every user_config entry to an environment variable, and only defined ones", () => {
    const referenced = Object.values(manifest.server.mcp_config.env).map(
      (value) => /^\$\{user_config\.([a-z_]+)\}$/.exec(value)?.[1]
    );
    expect(referenced).not.toContain(undefined);
    expect(new Set(referenced)).toEqual(new Set(Object.keys(manifest.user_config)));
  });

  it("collects the VRM token as a sensitive value", () => {
    const tokenKey = Object.entries(manifest.server.mcp_config.env).find(([name]) => name === "VRM_TOKEN")?.[1];
    const key = /user_config\.([a-z_]+)/.exec(tokenKey ?? "")?.[1] ?? "";
    expect(manifest.user_config[key]).toMatchObject({ type: "string", sensitive: true });
    const sensitive = Object.entries(manifest.user_config).filter(([, entry]) => entry.sensitive === true);
    expect(sensitive.map(([name]) => name)).toEqual([key]);
  });

  it("links this project's privacy policy and Victron's, over https", () => {
    expect(manifest.privacy_policies).toEqual([
      `${normaliseRepo(pkg.repository.url)}/blob/main/docs/PRIVACY.md`,
      "https://www.victronenergy.com/privacy-policy"
    ]);
  });

  it("requires the same Node major as package.json engines", () => {
    const major = (range: string) => /^>=(\d+)/.exec(range)?.[1];
    expect(major(pkg.engines.node)).toMatch(/^\d+$/);
    expect(major(manifest.compatibility.runtimes.node)).toBe(major(pkg.engines.node));
  });
});

/**
 * Whether .mcpbignore leaves out a repository root entry, with the gitignore rules the file uses:
 * a leading "/" anchors to the root, "*" stays within one path segment, "!" re-includes, and the
 * last matching line wins.
 */
function mcpbIgnores(rules: readonly string[], entry: string): boolean {
  let ignored = false;
  for (const rule of rules) {
    const negated = rule.startsWith("!");
    const glob = (negated ? rule.slice(1) : rule).replace(/^\//, "").replace(/\/$/, "");
    const source = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
    if (new RegExp(`^${source}$`).test(entry)) ignored = !negated;
  }
  return ignored;
}

describe(".mcpbignore (.mcpb bundle contents)", () => {
  const rules = text(".mcpbignore")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  /** What the bundle needs at its root: the manifest, the built server and its production dependencies. */
  const BUNDLED = ["LICENSE", "README.md", "dist", "manifest.json", "node_modules", "package.json"];
  /** Local-only entries that .gitignore already keeps out of a release checkout. */
  const LOCAL = new Set([".git", ".DS_Store", ".idea", ".vscode", "coverage", "reports", ".stryker-tmp"]);

  it("the matcher follows the gitignore rules the file relies on", () => {
    expect(mcpbIgnores(["/*.md", "!/README.md"], "README.md")).toBe(false);
    expect(mcpbIgnores(["/*.md", "!/README.md"], "SECURITY.md")).toBe(true);
    expect(mcpbIgnores(["/src/"], "src")).toBe(true);
    expect(mcpbIgnores(["/.*"], ".env")).toBe(true);
    expect(mcpbIgnores(["/*.config.*"], "vitest.config.ts")).toBe(true);
    expect(mcpbIgnores(["/*.config.*"], "configXts")).toBe(false);
    expect(mcpbIgnores(["/dist/"], "distribution")).toBe(false);
  });

  it("keeps what the bundle runs from", () => {
    for (const entry of BUNDLED) expect(mcpbIgnores(rules, entry), entry).toBe(false);
  });

  it("leaves out every other root entry of the repository", () => {
    const extra = readdirSync(ROOT).filter(
      (entry) => !BUNDLED.includes(entry) && !LOCAL.has(entry) && !mcpbIgnores(rules, entry)
    );
    expect(extra).toEqual([]);
  });

  it("leaves out secrets and release artefacts wherever they appear", () => {
    for (const entry of [".env", ".env.local", "victron-vrm-mcp-1.0.0.mcpb", "pkg-1.0.0.tgz", "sbom.cdx.json"]) {
      expect(mcpbIgnores(rules, entry), entry).toBe(true);
    }
  });
});

describe("gemini-extension.json", () => {
  it("runs the scoped package through npx and keeps the token in the keychain", () => {
    expect(Object.values(gemini.mcpServers)).toEqual([{ command: "npx", args: ["-y", pkg.name] }]);
    expect(gemini.settings.filter((setting) => setting.sensitive).map((setting) => setting.envVar)).toEqual([
      "VRM_TOKEN"
    ]);
  });
});

describe("install docs", () => {
  it("never tells anyone to run the unscoped package, which belongs to another author", () => {
    for (const file of ["llms-install.md", "README.md"]) {
      expect(text(file), file).not.toMatch(/npx\s+(-y\s+)?victron-vrm-mcp\b/);
    }
    expect(text("llms-install.md")).toContain(`npx -y ${pkg.name}`);
  });
});

describe("Dockerfile", () => {
  const stages = dockerfile.split(/^FROM /m).slice(1);

  it("labels the image with the registry name", () => {
    expect(dockerfile).toContain(`io.modelcontextprotocol.server.name="${pkg.mcpName}"`);
  });

  it("builds from a digest-pinned base image in every stage", () => {
    expect(stages.length).toBeGreaterThanOrEqual(2);
    const image = /^ARG NODE_IMAGE=(\S+)$/m.exec(dockerfile)?.[1] ?? "";
    expect(image).toMatch(/^node:\d+-alpine@sha256:[a-f0-9]{64}$/);
    for (const stage of stages) expect(stage).toMatch(/^\$\{NODE_IMAGE\} AS \w+/);
  });

  it("runs the final stage as a non-root user, with the package binary as entrypoint", () => {
    const final = stages.at(-1) ?? "";
    const users = Array.from(final.matchAll(/^USER (\S+)$/gm), (match) => match[1]);
    expect(users.at(-1)).toBe("node");
    expect(final).toContain(`ENTRYPOINT ["node", "${pkg.bin["vrm-mcp"]}"]`);
  });
});
