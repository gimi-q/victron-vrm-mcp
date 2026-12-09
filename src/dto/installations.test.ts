import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { SystemOverviewResponse, TagsResponse } from "../vrm/endpoints/installations.js";
import { SystemOverviewDto, TagsDto, toSystemOverviewDto, toTagsDto } from "./installations.js";

describe("toSystemOverviewDto", () => {
  const raw = SystemOverviewResponse.parse(loadFixture("installations", "system-overview").body);

  it("maps the 9 demo devices with ISO times and no network details", () => {
    const dto = toSystemOverviewDto(raw, 151734);
    expect(SystemOverviewDto.parse(dto)).toEqual(dto);
    expect(dto.devices).toHaveLength(9);
    expect(dto.devices[0]).toEqual({
      name: "Gateway",
      customName: null,
      productName: "Cerbo GX",
      firmwareVersion: "v3.86",
      instance: null,
      lastConnection: "2026-12-07T17:25:52+00:00"
    });
    expect(dto.devices[4]).toMatchObject({ name: "Tank", customName: "Fresh water tank", instance: 20 });
    expect(dto.devices[1]?.customName).toBeNull();
    expect(JSON.stringify(dto)).not.toMatch(/10\.230|3\.74\.173|remote|vnc/i);
  });

  it("maps false and missing values to null", () => {
    const dto = toSystemOverviewDto(
      { success: true, records: { devices: [{ name: "X", lastConnection: false, customName: "c" }] } },
      1
    );
    expect(dto).toEqual({
      idSite: 1,
      timeZone: "UTC",
      devices: [
        { name: "X", customName: "c", productName: null, firmwareVersion: null, instance: null, lastConnection: null }
      ]
    });
  });
});

describe("toTagsDto", () => {
  it("flattens the spec example in VRM's order", () => {
    const dto = toTagsDto(TagsResponse.parse(loadFixture("installations", "tags").body), 7);
    expect(TagsDto.parse(dto)).toEqual(dto);
    expect(dto).toEqual({
      idSite: 7,
      tags: [
        { name: "No alarm", source: "predefined" },
        { name: "foo", source: "group" },
        { name: "bar", source: "team" },
        { name: "baz", source: "user" }
      ]
    });
  });

  it("handles an empty map", () => {
    expect(toTagsDto({ success: true, tags: {} }, 7)).toEqual({ idSite: 7, tags: [] });
  });
});
