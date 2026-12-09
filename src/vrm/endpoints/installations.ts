/**
 * Installations domain: VRM endpoint wrappers for one site. See src/vrm/endpoints/users.ts for the
 * conventions. Owner: B1-A.
 */
import * as z from "zod";
import type { VrmClient, VrmResponse } from "../http.js";

/**
 * One device in the system overview. Live shape: test/fixtures/installations/system-overview.json
 * (demo-live 2026-12-07). The gateway record also carries network details (LAN and remote-support
 * IP addresses and ports); they are deliberately not declared, so they are dropped at parse time.
 */
export const DeviceRecord = z.object({
  name: z.string(),
  customName: z.string().nullish(),
  productName: z.string().nullish(),
  firmwareVersion: z.string().nullish(),
  instance: z.int().nullish(),
  lastConnection: z.union([z.number(), z.string(), z.boolean()]).nullish()
});
export type DeviceRecord = z.infer<typeof DeviceRecord>;

export const SystemOverviewResponse = z.object({
  success: z.literal(true),
  records: z.object({ devices: z.array(DeviceRecord) })
});
export type SystemOverviewResponse = z.infer<typeof SystemOverviewResponse>;

/** GET /installations/{idSite}/system-overview. */
export function getSystemOverview(
  vrm: VrmClient,
  idSite: number,
  signal?: AbortSignal
): Promise<VrmResponse<SystemOverviewResponse>> {
  return vrm.getJson({ route: "installations.systemOverview", params: { idSite }, signal }, SystemOverviewResponse);
}

export const TAG_SOURCES = ["user", "team", "group", "predefined"] as const;
export type TagSource = (typeof TAG_SOURCES)[number];

/** GET /installations/{idSite}/tags: tag names grouped by source (spec, 2026-12-07). */
export const TagsResponse = z.object({
  success: z.literal(true),
  tags: z.record(z.string(), z.array(z.string()))
});
export type TagsResponse = z.infer<typeof TagsResponse>;

export function getTags(
  vrm: VrmClient,
  params: { readonly idSite: number; readonly source?: TagSource | undefined },
  signal?: AbortSignal
): Promise<VrmResponse<TagsResponse>> {
  return vrm.getJson(
    { route: "installations.tags", params: { idSite: params.idSite }, query: { filter: params.source }, signal },
    TagsResponse
  );
}
