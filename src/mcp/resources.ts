/**
 * MCP resources: four references and one resource template.
 *
 * | URI                              | Content                                               | Source       |
 * | -------------------------------- | ----------------------------------------------------- | ------------ |
 * | vrm://reference/attribute-codes  | VRM data-attribute catalogue (id, code, unit, type)   | VRM, cached  |
 * | vrm://reference/stats            | Stats types, intervals with max range, presets        | code         |
 * | vrm://reference/errors           | Error codes, retryability, hints, next tools          | code         |
 * | vrm://reference/toolsets         | Toolsets, their tools and which are enabled           | registry     |
 * | vrm://installations/{idSite}     | Compact site card with data age and site tools        | VRM, cached  |
 *
 * Every body is JSON, validated against the zod schema in RESOURCES / SiteCardDto and sanitised
 * like tool output. Bodies read from VRM use the tool envelope { data, meta } so meta.demo,
 * meta.asOf, meta.stale and meta.cached mean the same as in tool results. Cache hints for the
 * 2026-07-28 revision follow the VRM core's TTL for the route; the SDK leaves 2025-era responses
 * untouched. Failures become JSON-RPC errors (see errors.ts).
 *
 * Runtime-agnostic: no Node imports.
 */
import { ProtocolError, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import type * as z from "zod";
import { resultSchema } from "../registry.js";
import { sanitizeDeep } from "../sanitize.js";
import { getDataAttributes } from "../vrm/endpoints/diagnostics.js";
import { RecordingVrmClient } from "../vrm/provenance.js";
import { ErrorReference, errorReference, toProtocolError } from "./errors.js";
import {
  AttributeCatalogue,
  StatsReference,
  ToolsetMap,
  statsReference,
  toAttributeCatalogue,
  toolsetMap
} from "./references.js";
import { SiteCardDto, checkSiteId, completeSiteIds, readSiteCard } from "./sites.js";
import type { ExtrasContext } from "./context.js";
import type { VrmClient } from "../vrm/http.js";
import type { Annotations, CacheHint, McpServer, ReadResourceResult } from "@modelcontextprotocol/server";

export const JSON_MIME_TYPE = "application/json";
const MINUTE_MS = 60_000;

export const SITE_CARD_TEMPLATE = "vrm://installations/{idSite}";

/** The SDK's options for a resource, minus what this module fills in itself. */
interface ResourceOptions {
  readonly title: string;
  readonly description: string;
  readonly annotations: Annotations;
  readonly cacheHint: CacheHint;
}

export interface ReferenceResource extends ResourceOptions {
  readonly name: string;
  readonly uri: string;
  /** Validates the JSON body (and is the schema the tests check it against). */
  readonly schema: z.ZodType;
  /** Returns the body before validation; `vrm` records provenance for VRM-backed bodies. */
  readonly read: (context: ExtrasContext, vrm: VrmClient, signal: AbortSignal | undefined) => Promise<unknown>;
  /** Whether the body comes from VRM (and is wrapped in { data, meta }). */
  readonly fromVrm: boolean;
}

const forAssistant = (priority: number): Annotations => ({ audience: ["assistant"], priority });

export const RESOURCES: readonly ReferenceResource[] = [
  {
    name: "attribute-codes",
    uri: "vrm://reference/attribute-codes",
    title: "VRM data attribute codes",
    description:
      "Catalogue of VRM data attributes: id, code, description, unit and data type, sorted by id. Use it to decode codes in stats, diagnostics and alarms. Read from VRM and cached for 30 minutes.",
    annotations: forAssistant(0.6),
    cacheHint: { ttlMs: 30 * MINUTE_MS, cacheScope: "private" },
    schema: resultSchema(AttributeCatalogue),
    fromVrm: true,
    read: async (_context, vrm, signal) => toAttributeCatalogue(await getDataAttributes(vrm, signal))
  },
  {
    name: "stats-reference",
    uri: "vrm://reference/stats",
    title: "Stats types, intervals and presets",
    description:
      "The stats types, intervals (with the longest range VRM allows for each) and time presets that vrm_get_stats and vrm_get_overall_stats accept.",
    annotations: forAssistant(0.5),
    cacheHint: { ttlMs: 60 * MINUTE_MS, cacheScope: "public" },
    schema: StatsReference,
    fromVrm: false,
    read: () => Promise.resolve(statsReference())
  },
  {
    name: "error-codes",
    uri: "vrm://reference/errors",
    title: "Error codes",
    description:
      "Every error code a tool can return, whether a retry can help, the default hint and the suggested next tool, plus how resources and prompts report errors.",
    annotations: forAssistant(0.4),
    cacheHint: { ttlMs: 60 * MINUTE_MS, cacheScope: "public" },
    schema: ErrorReference,
    fromVrm: false,
    read: () => Promise.resolve(errorReference())
  },
  {
    name: "toolsets",
    uri: "vrm://reference/toolsets",
    title: "Toolsets and tools",
    description:
      "The toolsets of this server, the tools in each and which are enabled here, with how the operator enables more.",
    annotations: forAssistant(0.3),
    cacheHint: { ttlMs: 60 * MINUTE_MS, cacheScope: "public" },
    schema: ToolsetMap,
    fromVrm: false,
    read: (context) => Promise.resolve(toolsetMap(context))
  }
];

export const SITE_CARD_SCHEMA = resultSchema(SiteCardDto);

/** Runs `read` against a recording client and wraps the result as { data, meta }. */
export async function withMeta(
  context: ExtrasContext,
  read: (vrm: VrmClient) => Promise<unknown>
): Promise<{ data: unknown; meta: { demo: boolean; asOf: string; stale: boolean; cached: boolean } }> {
  const vrm = new RecordingVrmClient(context.host.deps.vrm);
  const data = await read(vrm);
  const provenance = vrm.provenance();
  return {
    data,
    meta: {
      demo: context.host.deps.vrm.demo,
      asOf: new Date(provenance.asOf ?? context.now()).toISOString(),
      stale: provenance.stale,
      cached: provenance.cached
    }
  };
}

function jsonBody(uri: string, schema: z.ZodType, value: unknown): ReadResourceResult {
  const body = sanitizeDeep(schema.parse(value));
  return { contents: [{ uri, mimeType: JSON_MIME_TYPE, text: JSON.stringify(body) }] };
}

/** Maps failures to JSON-RPC errors; errors the SDK already understands pass through. */
export async function guarded(context: ExtrasContext, uri: string, run: () => Promise<ReadResourceResult>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    const mapped = toProtocolError(error);
    const code = (mapped.data as { code: string }).code;
    if (code === "internal") context.host.deps.logger.error("resource read failed", { uri, why: String(error) });
    else context.host.deps.logger.warn("resource read failed", { uri, code });
    throw mapped;
  }
}

export function registerResources(server: McpServer, context: ExtrasContext): void {
  // Declared before the first registerResource, which would otherwise advertise listChanged: true.
  server.server.registerCapabilities({ resources: { listChanged: false } });
  for (const resource of RESOURCES) {
    const { name, uri, title, description, annotations, cacheHint } = resource;
    server.registerResource(
      name,
      uri,
      { title, description, mimeType: JSON_MIME_TYPE, annotations, cacheHint },
      (_uri, ctx) =>
        guarded(context, uri, async () => {
          const signal = ctx.mcpReq.signal;
          const value = resource.fromVrm
            ? await withMeta(context, (vrm) => resource.read(context, vrm, signal))
            : await resource.read(context, context.host.deps.vrm, signal);
          return jsonBody(uri, resource.schema, value);
        })
    );
  }

  const template = new ResourceTemplate(SITE_CARD_TEMPLATE, {
    list: undefined,
    complete: { idSite: (value) => completeSiteIds(context, value) }
  });
  server.registerResource(
    "site-card",
    template,
    {
      title: "Site card",
      description:
        "Compact card for one installation: name, portal id, time zone, access level, last data time with age and a stale flag (no data for 30 minutes), active alarms, tags and the enabled tools that take this site. Sites outside VRM_ALLOWED_SITES are refused.",
      mimeType: JSON_MIME_TYPE,
      annotations: { audience: ["user", "assistant"], priority: 0.8 },
      cacheHint: { ttlMs: 2 * MINUTE_MS, cacheScope: "private" }
    },
    (uri, variables, ctx) =>
      guarded(context, uri.href, async () => {
        const idSite = checkSiteId(variables.idSite, context.allowedSites);
        const value = await withMeta(context, (vrm) => readSiteCard(context, vrm, idSite, ctx.mcpReq.signal));
        if (value.data === undefined) throw new ResourceNotFoundError(uri.href);
        return jsonBody(uri.href, SITE_CARD_SCHEMA, value);
      })
  );
}
