/**
 * The release workflow's npm dist-tag step (regression WS4 F1): npm refuses to publish a
 * prerelease version without --tag, and a prerelease must never become `latest`. The step's own
 * shell script is run here for a range of versions, and the publish step must pass its output.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import * as z from "zod";

const Step = z.object({ id: z.string().optional(), name: z.string().optional(), run: z.string().optional() });
const Workflow = z.object({ jobs: z.object({ publish: z.object({ steps: z.array(Step) }) }) });

const steps = Workflow.parse(
  parse(readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "release.yml"), "utf8"))
).jobs.publish.steps;

function distTag(version: string): string {
  const script = steps.find((step) => step.id === "dist-tag")?.run ?? "";
  const dir = mkdtempSync(join(tmpdir(), "dist-tag-"));
  const output = join(dir, "output");
  try {
    execFileSync("bash", ["-euo", "pipefail", "-c", script], {
      env: { PATH: process.env.PATH, VERSION: version, GITHUB_OUTPUT: output }
    });
    return readFileSync(output, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("release workflow npm dist-tag", () => {
  it("publishes a prerelease under next and a release under latest", () => {
    expect(distTag("1.0.0-alpha.0")).toBe("tag=next\n");
    expect(distTag("1.0.0-rc.1")).toBe("tag=next\n");
    expect(distTag("1.0.0-rc.1+build.5")).toBe("tag=next\n");
    expect(distTag("1.0.0")).toBe("tag=latest\n");
    expect(distTag("2.3.4")).toBe("tag=latest\n");
    // A hyphen in build metadata does not make a prerelease.
    expect(distTag("1.0.0+build-7")).toBe("tag=latest\n");
  });

  it("passes the tag to npm publish, after the step that computes it", () => {
    const tagAt = steps.findIndex((step) => step.id === "dist-tag");
    const publishAt = steps.findIndex((step) => step.run?.startsWith("npm publish") === true);
    expect(tagAt).toBeGreaterThanOrEqual(0);
    expect(publishAt).toBeGreaterThan(tagAt);
    expect(steps[publishAt]?.run).toContain('--tag "$DIST_TAG"');
  });
});
