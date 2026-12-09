/**
 * Installations domain DTOs (one site): device overview and tags. Owner: B1-A.
 */
import * as z from "zod";
import { TAG_SOURCES } from "../vrm/endpoints/installations.js";
import { localIsoOrNull } from "../time.js";
import type { SystemOverviewResponse, TagsResponse } from "../vrm/endpoints/installations.js";

export const SystemOverviewDto = z.object({
  idSite: z.int(),
  timeZone: z.string(),
  devices: z.array(
    z.object({
      name: z.string().describe("Device role, e.g. Solar Charger"),
      customName: z.string().nullable(),
      productName: z.string().nullable(),
      firmwareVersion: z.string().nullable(),
      instance: z.int().nullable(),
      lastConnection: z.string().nullable()
    })
  )
});
export type SystemOverviewDto = z.infer<typeof SystemOverviewDto>;

/** Network details of the gateway (IP addresses, ports, VNC state) are never part of the DTO. */
export function toSystemOverviewDto(raw: SystemOverviewResponse, idSite: number): SystemOverviewDto {
  return {
    idSite,
    timeZone: "UTC",
    devices: raw.records.devices.map((device) => ({
      name: device.name,
      customName: device.customName === "" ? null : (device.customName ?? null),
      productName: device.productName ?? null,
      firmwareVersion: device.firmwareVersion ?? null,
      instance: device.instance ?? null,
      lastConnection: localIsoOrNull(device.lastConnection, "UTC")
    }))
  };
}

export const TagSourceSchema = z.enum(TAG_SOURCES);

export const TagsDto = z.object({
  idSite: z.int(),
  tags: z.array(z.object({ name: z.string(), source: z.string() }))
});
export type TagsDto = z.infer<typeof TagsDto>;

/** Flattens VRM's { source: [names] } map into one list, in VRM's order. */
export function toTagsDto(raw: TagsResponse, idSite: number): TagsDto {
  return {
    idSite,
    tags: Object.entries(raw.tags).flatMap(([tagSource, names]) => names.map((name) => ({ name, source: tagSource })))
  };
}
