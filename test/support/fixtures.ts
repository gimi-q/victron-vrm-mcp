/**
 * Fixture loading with provenance. Every fixture under test/fixtures/<domain>/<name>.json is
 *
 *   { "provenance": { "kind": "demo-live" | "spec-example" | "user-scrubbed", "source": "...",
 *                     "capturedAt": "YYYY-MM-DD", "notes"?: "..." },
 *     "status"?: 200, "body": <the VRM response body> }
 *
 * - demo-live: captured from the public VRM demo account (read-only, no personal data).
 * - spec-example: copied from the official OpenAPI example.
 * - user-scrubbed: from a real installation with every identifier replaced; needs "scrubbedBy".
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod";

export const FIXTURES_DIR = join(import.meta.dirname, "..", "fixtures");

export const ProvenanceSchema = z
  .object({
    kind: z.enum(["demo-live", "spec-example", "user-scrubbed"]),
    source: z.string().min(1),
    capturedAt: z.iso.date(),
    scrubbedBy: z.string().min(1).optional(),
    notes: z.string().optional()
  })
  .strict()
  .refine((p) => p.kind !== "user-scrubbed" || p.scrubbedBy !== undefined, {
    error: "user-scrubbed fixtures must say who scrubbed them (scrubbedBy)"
  });

export const FixtureSchema = z
  .object({
    provenance: ProvenanceSchema,
    status: z.int().min(100).max(599).optional(),
    body: z.unknown()
  })
  .strict();

export type Fixture = z.infer<typeof FixtureSchema>;

export function loadFixture(domain: string, name: string): Fixture {
  const raw: unknown = JSON.parse(readFileSync(join(FIXTURES_DIR, domain, `${name}.json`), "utf8"));
  return FixtureSchema.parse(raw);
}

/** Every fixture file, as [domain, name] pairs. */
export function listFixtures(): [string, string][] {
  return readdirSync(FIXTURES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((dir) =>
      readdirSync(join(FIXTURES_DIR, dir.name))
        .filter((file) => file.endsWith(".json"))
        .map((file): [string, string] => [dir.name, file.replace(/\.json$/, "")])
    );
}
