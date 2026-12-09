import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { localIsoIn } from "../../test/support/zone.js";
import { InstallationsResponse, SearchResponse, UsersMeResponse } from "../vrm/endpoints/users.js";
import {
  ACCESS_LEVELS,
  CapabilitiesDto,
  InstallationListDto,
  SearchResultDto,
  UserMeDto,
  accessLevelName,
  enabledToolsets,
  grantedPermissions,
  toCapabilitiesDto,
  toInstallationDto,
  toInstallationListDto,
  toSearchResultDto,
  toUserMeDto
} from "./users.js";
import type { InstallationRecord } from "../vrm/endpoints/users.js";

const me = UsersMeResponse.parse(loadFixture("users", "me").body);
const installations = InstallationsResponse.parse(loadFixture("users", "installations").body).records;
const extended = InstallationsResponse.parse(loadFixture("users", "installations-extended").body).records;

describe("toUserMeDto", () => {
  it("maps the live demo response and masks the email", () => {
    const dto = toUserMeDto(me, { exposePii: false });
    expect(dto).toEqual({
      idUser: 22,
      name: "Demo User",
      email: "d***@victronenergy.com",
      country: "The Netherlands",
      accessLevel: 0,
      idAccessToken: null
    });
    expect(UserMeDto.parse(dto)).toEqual(dto);
  });

  it("exposes the email with VRM_EXPOSE_PII", () => {
    expect(toUserMeDto(me, { exposePii: true }).email).toBe("demo@victronenergy.com");
  });

  it("turns missing optional fields into null", () => {
    expect(toUserMeDto({ success: true, user: { id: 5, name: "N" } }, { exposePii: false })).toEqual({
      idUser: 5,
      name: "N",
      email: null,
      country: null,
      accessLevel: null,
      idAccessToken: null
    });
  });

  it("keeps a real access token id", () => {
    expect(
      toUserMeDto(
        { success: true, user: { id: 5, name: "N", idAccessToken: 77, accessLevel: 2 } },
        { exposePii: false }
      )
    ).toMatchObject({ idAccessToken: 77, accessLevel: 2 });
  });
});

describe("accessLevelName", () => {
  it.each([
    [0, "monitoring"],
    [1, "full_control"],
    [2, "technician"],
    [3, null],
    [-1, null],
    [null, null],
    [undefined, null]
  ])("%j -> %j", (level, name) => {
    expect(accessLevelName(level)).toBe(name);
  });

  it("matches the spec order", () => {
    expect(ACCESS_LEVELS).toEqual(["monitoring", "full_control", "technician"]);
  });
});

describe("toInstallationListDto", () => {
  it("maps the 7 demo sites without the extended fields", () => {
    const dto = toInstallationListDto(installations, { idUser: 22, extended: false });
    expect(InstallationListDto.parse(dto)).toEqual(dto);
    expect(dto.count).toBe(7);
    expect(dto.idUser).toBe(22);
    expect(dto.installations[0]).toEqual({
      idSite: 151734,
      name: "35ft Yacht",
      identifier: "d41243cd7c66",
      timezone: "Africa/Casablanca",
      owner: true,
      accessLevel: 0,
      lastSeen: null,
      activeAlarms: null,
      tags: null
    });
  });

  it("adds last seen, alarms and tag names when extended, and nothing about location", () => {
    const dto = toInstallationListDto(extended, { idUser: 22, extended: true });
    expect(dto.installations[0]).toMatchObject({
      idSite: 151734,
      accessLevel: 0,
      lastSeen: localIsoIn("Africa/Casablanca", Date.UTC(2026, 11, 7, 17, 25, 52)),
      activeAlarms: 0,
      tags: ["No alarm", "demo", "Out for Hire"]
    });
    const text = JSON.stringify(dto);
    for (const leak of ["44.71", "-2.109", "Latitude", "mqtt", "view_permissions"]) expect(text).not.toContain(leak);
  });

  it("ignores extended fields VRM sends when they were not asked for", () => {
    const record: InstallationRecord = {
      idSite: 1,
      name: "n",
      num_alarms: 2,
      tags: [{ name: "t" }],
      last_timestamp: 1796664352
    };
    expect(toInstallationDto(record, false)).toMatchObject({ lastSeen: null, activeAlarms: null, tags: null });
    expect(toInstallationDto(record, true)).toMatchObject({ activeAlarms: 2, tags: ["t"] });
    // No timezone on the record: lastSeen falls back to UTC.
    expect(toInstallationDto(record, true).lastSeen).toBe("2026-12-07T17:25:52+00:00");
    expect(toInstallationDto({ ...record, timezone: "Europe/Amsterdam" }, true).lastSeen).toBe(
      "2026-12-07T18:25:52+01:00"
    );
    expect(toInstallationDto({ idSite: 1, name: "n" }, true)).toMatchObject({
      lastSeen: null,
      activeAlarms: null,
      tags: null
    });
  });

  it("maps missing base fields to null", () => {
    expect(toInstallationDto({ idSite: 3, name: "x" }, false)).toEqual({
      idSite: 3,
      name: "x",
      identifier: null,
      timezone: null,
      owner: null,
      accessLevel: null,
      lastSeen: null,
      activeAlarms: null,
      tags: null
    });
  });
});

describe("toSearchResultDto", () => {
  it("maps the demo search and drops the HTML highlight", () => {
    const dto = toSearchResultDto(SearchResponse.parse(loadFixture("users", "search").body), "yacht");
    expect(SearchResultDto.parse(dto)).toEqual(dto);
    expect(dto).toEqual({
      query: "yacht",
      count: 2,
      results: [
        { idSite: 151734, identifier: "d41243cd7c66", name: "35ft Yacht" },
        { idSite: 151755, identifier: "102c6bf7d268", name: "50ft Yacht" }
      ]
    });
    expect(JSON.stringify(dto)).not.toContain("<em>");
  });

  it("counts what it returns and never echoes VRM's own counters (they ignore VRM_ALLOWED_SITES)", () => {
    const raw = SearchResponse.parse({
      success: true,
      results: [{ site_id: 4 }],
      count: 950,
      total: 950,
      page: 1,
      pages: 95
    });
    expect(JSON.stringify(toSearchResultDto(raw, "q"))).not.toMatch(/95/);
  });

  it("maps an empty search and missing names", () => {
    expect(toSearchResultDto(SearchResponse.parse(loadFixture("users", "search-empty").body), "q")).toEqual({
      query: "q",
      count: 0,
      results: []
    });
    expect(toSearchResultDto({ success: true, results: [{ site_id: 4 }] }, "q")).toEqual({
      query: "q",
      count: 1,
      results: [{ idSite: 4, identifier: null, name: null }]
    });
  });
});

describe("toCapabilitiesDto", () => {
  const base = {
    me,
    installations: extended,
    toolsets: ["core", "composites"],
    toolCount: 6,
    headroom: 198,
    maxSites: 50
  };

  it("summarises account, toolsets, rate headroom and per-site rights", () => {
    const dto = toCapabilitiesDto(base);
    expect(CapabilitiesDto.parse(dto)).toEqual(dto);
    expect(dto).toMatchObject({
      account: { idUser: 22, name: "Demo User", accessLevel: 0, idAccessToken: null },
      toolsets: ["core", "composites"],
      toolCount: 6,
      rateHeadroom: 198,
      siteCount: 2,
      sitesTruncated: false
    });
    expect(dto.sites[0]).toEqual({
      idSite: 151734,
      name: "35ft Yacht",
      accessLevel: "monitoring",
      permissions: [
        "exact_location",
        "rc_gui_v2",
        "rc_gui_v2_extra_arguments",
        "settings",
        "support_concurrent_firmware_updates",
        "twoway",
        "vebus"
      ]
    });
    expect(JSON.stringify(dto)).not.toContain("@");
  });

  it("truncates the site list at maxSites and says so", () => {
    const dto = toCapabilitiesDto({ ...base, installations, maxSites: 3 });
    expect(dto.siteCount).toBe(7);
    expect(dto.sitesTruncated).toBe(true);
    expect(dto.sites.map((site) => site.idSite)).toEqual([151734, 151755, 219742]);
    expect(toCapabilitiesDto({ ...base, installations, maxSites: 7 }).sitesTruncated).toBe(false);
  });

  it("copies the toolset list and handles unknown values", () => {
    const toolsets = ["core"];
    const dto = toCapabilitiesDto({
      ...base,
      toolsets,
      headroom: null,
      me: { success: true, user: { id: 1, name: "x" } },
      installations: [{ idSite: 1, name: "n" }]
    });
    toolsets.push("later");
    expect(dto.toolsets).toEqual(["core"]);
    expect(dto.account).toEqual({ idUser: 1, name: "x", accessLevel: null, idAccessToken: null });
    expect(dto.rateHeadroom).toBeNull();
    expect(dto.sites[0]).toEqual({ idSite: 1, name: "n", accessLevel: null, permissions: [] });
  });
});

describe("enabledToolsets", () => {
  const defs = [
    { name: "a", toolset: "admin-readonly" },
    { name: "b", toolset: "core" },
    { name: "c", toolset: "stats" },
    { name: "d", toolset: "core" }
  ] as const;

  it("lists toolsets with an enabled tool, in canonical order, and counts enabled tools", () => {
    expect(enabledToolsets(defs, new Set(["a", "b", "d"]))).toEqual({
      toolsets: ["core", "admin-readonly"],
      toolCount: 3
    });
  });

  it("is empty before tools are finalized", () => {
    expect(enabledToolsets(defs, undefined)).toEqual({ toolsets: [], toolCount: 0 });
    expect(enabledToolsets(defs, new Set())).toEqual({ toolsets: [], toolCount: 0 });
  });
});

describe("grantedPermissions", () => {
  it("keeps only true values, sorted", () => {
    expect(grantedPermissions({ b: true, a: true, c: false, d: "true", e: 1 })).toEqual(["a", "b"]);
    expect(grantedPermissions(null)).toEqual([]);
    expect(grantedPermissions(undefined)).toEqual([]);
  });
});
