/**
 * Class-wide location guard (ADR-005; regression for release review WS1 F1, F6 and NEW-1).
 *
 * A GPS position is a VRM data attribute like any other, so every tool that passes VRM attribute
 * values through can leak one. This file feeds latitude and longitude to EVERY such tool, under
 * each of the three ways VRM can identify them (the code lt/lg, a LAT/LNG format, a
 * Latitude/Longitude description) and asserts that no coordinate digit reaches the client at the
 * default precision (none).
 *
 * The first test pins the tool inventory: a new tool must be added either to ATTRIBUTE_TOOLS
 * (and so get the leak test) or to NO_ATTRIBUTE_VALUES with the reason it cannot carry a VRM
 * attribute value. The second half reads src/dto as text: a DTO module that handles attribute
 * codes must import the shared classifier from src/dto/location.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { connectHttp } from "./support/clients.js";
import { listTools } from "./support/catalog.js";
import { TEST_TOKEN, testServer } from "./support/server.js";
import type { FakeVrm } from "./support/fake-vrm.js";

const SITE = 151734;
const LAT = 47.123456;
const LON = 8.654321;
/** Any trace of either coordinate, rounded or not, down to one decimal. */
const COORDINATE = /47\.1|8\.6/;
/**
 * At city precision: a coordinate finer than 2 decimals, or 94.x, the sum of two latitudes (a
 * total from which total / pointCount gives back the exact mean position).
 */
const FINER_THAN_CITY = /47\.12\d|8\.65\d|94\.\d/;
const NOW_S = Date.UTC(2026, 11, 7, 12) / 1000;
const ENV = { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "all,widgets,location,admin-readonly" };

type Identified = "code" | "format" | "description";

interface Scenario {
  /** How the position is identified; "unidentified" has no code or description at all (fail closed). */
  readonly via: "code" | "format" | "description" | "unidentified";
  readonly args: Record<string, unknown>;
  readonly script: (fake: FakeVrm) => void;
}

const withZone = (fake: FakeVrm) =>
  fake
    .on("GET", "/users/me", { json: { success: true, user: { id: 22, name: "Demo" } } })
    .on("GET", "/users/22/installations", {
      json: { success: true, records: [{ idSite: SITE, timezone: "UTC" }] }
    });

/** Diagnostics records, one pair per identification route. */
const diagnostics = (via: Identified) => {
  const pair = {
    code: [
      { code: "lt", rawValue: LAT, formattedValue: `${LAT} LAT` },
      { code: "lg", rawValue: LON, formattedValue: `${LON} LNG` }
    ],
    format: [
      { code: "q1", formatWithUnit: "%.5F LAT", rawValue: LAT, formattedValue: `${LAT}` },
      { code: "q2", formatWithUnit: "%.5F LNG", rawValue: LON, formattedValue: `${LON}` }
    ],
    description: [
      { code: "q1", description: "Latitude", rawValue: `${LAT}`, formattedValue: `${LAT}` },
      { code: "q2", description: "GPS Longitude", rawValue: LON, formattedValue: `${LON}` }
    ]
  }[via];
  return pair.map((record, index) => ({
    idSite: SITE,
    timestamp: NOW_S,
    Device: "GPS",
    idDataAttribute: index,
    ...record
  }));
};

/** The same pair as a widget data/meta map. */
const widget = (via: Identified) => {
  const records = diagnostics(via);
  return {
    success: true,
    records: {
      data: Object.fromEntries(records.map((record, index) => [String(10 + index), { ...record, secondsAgo: 1 }])),
      meta: Object.fromEntries(
        records.map((record, index) => [
          String(10 + index),
          { code: record.code, description: "description" in record ? record.description : record.code }
        ])
      )
    }
  };
};

/** Alarm rules with thresholds on the pair. */
const alarmRules = (via: Identified) => {
  const records = diagnostics(via);
  return {
    success: true,
    alarms: records.map((_record, index) => ({ idDataAttribute: index + 1, lowAlarm: LAT, highAlarm: LON })),
    attributes: records.map((record, index) => ({
      idDataAttribute: index + 1,
      code: record.code,
      ...("formatWithUnit" in record ? { formatWithUnit: record.formatWithUnit } : {}),
      ...("description" in record ? { description: record.description } : {})
    }))
  };
};

const ALL_VIAS = ["code", "format", "description"] as const;

/**
 * A log report as VRM writes it (3 header rows: device group, name, unit), with a GPS device. The
 * position is identified by the column name, or (format) only by a LAT/LNG unit under a neutral
 * group, as the classifier would see an unnamed column.
 */
const gpsLogCsv = (via: "description" | "format") =>
  [
    via === "description"
      ? "timestamp,GPS [1],GPS [1],GPS [1],Battery Monitor [288]"
      : "timestamp,D [1],D [1],D [1],Battery Monitor [288]",
    via === "description" ? "UTC,Latitude,Longitude,Speed,Voltage" : "UTC,Q1,Q2,Speed,Voltage",
    via === "description" ? ",,,m/s,V" : ",LAT,LNG,m/s,V",
    `2026-12-07 10:00:00,${LAT},${LON},3.5,12.5`,
    `2026-12-07 10:15:00,${LAT},${LON},3.5,12.6`
  ].join("\n");

/** Every tool whose result carries VRM data attribute values, with how to feed it a position. */
const ATTRIBUTE_TOOLS: Readonly<Record<string, readonly Scenario[]>> = {
  vrm_get_diagnostics: [
    ...ALL_VIAS.map((via): Scenario => ({
      via,
      args: { idSite: SITE },
      script: (fake) =>
        fake.on("GET", `/installations/${SITE}/diagnostics`, {
          json: { success: true, records: diagnostics(via), num_records: 2 }
        })
    })),
    {
      via: "unidentified",
      args: { idSite: SITE },
      script: (fake) =>
        fake.on("GET", `/installations/${SITE}/diagnostics`, {
          json: {
            success: true,
            records: [
              { idSite: SITE, timestamp: NOW_S, rawValue: LAT, formattedValue: `${LAT}` },
              { idSite: SITE, timestamp: NOW_S, rawValue: LON, formattedValue: `${LON}` }
            ],
            num_records: 2
          }
        })
    }
  ],
  vrm_get_widget: ALL_VIAS.map((via) => ({
    via,
    args: { idSite: SITE, widget: "Status" },
    script: (fake) => fake.on("GET", `/installations/${SITE}/widgets/Status`, { json: widget(via) })
  })),
  vrm_get_alarm_rules: [
    ...ALL_VIAS.map((via): Scenario => ({
      via,
      args: { idSite: SITE },
      script: (fake) => fake.on("GET", `/installations/${SITE}/alarms`, { json: alarmRules(via) })
    })),
    {
      // Rules on attributes VRM sent no metadata for (security review: this failed open).
      via: "unidentified",
      args: { idSite: SITE },
      script: (fake) =>
        fake.on("GET", `/installations/${SITE}/alarms`, {
          json: { success: true, alarms: [{ idDataAttribute: 77, lowAlarm: LAT, highAlarm: LON }], attributes: [] }
        })
    }
  ],
  // /stats and /overallstats name series by code only: there is no format or description to read.
  vrm_get_stats: [
    {
      via: "code",
      args: { idSite: SITE, type: "venus" },
      script: (fake) =>
        withZone(fake).on("GET", `/installations/${SITE}/stats`, {
          json: {
            success: true,
            records: {
              lt: [
                [NOW_S * 1000, LAT],
                [NOW_S * 1000 + 3_600_000, LAT]
              ],
              lg: [[NOW_S * 1000, LON]]
            },
            totals: { lt: 2 * LAT, lg: LON }
          }
        })
    }
  ],
  vrm_get_overall_stats: [
    {
      via: "code",
      args: { idSite: SITE, type: "venus" },
      script: (fake) =>
        fake.on("GET", `/installations/${SITE}/overallstats`, {
          json: { success: true, records: { today: { totals: { lt: 2 * LAT, lg: LON } } } }
        })
    }
  ],
  // The search's attribute list has codes and formats, no descriptions.
  vrm_search_installations_by_attribute: (["code", "format"] as const).map((via) => ({
    via,
    args: { query: "bs>=1" },
    script: (fake) =>
      fake.on("GET", "/installation-data-attributes", {
        json: {
          success: true,
          records: [
            via === "code"
              ? { idSite: SITE, value_bs: 80, value_lt: LAT, value_lg: LON }
              : { idSite: SITE, value_bs: 80, value_q1: LAT, value_q2: LON }
          ],
          attributes: [
            { idDataAttribute: 1, code: "bs", formatWithUnit: "%.1F %%" },
            ...(via === "format"
              ? [
                  { idDataAttribute: 2, code: "q1", formatWithUnit: "%.5F LAT" },
                  { idDataAttribute: 3, code: "q2", formatWithUnit: "%.5F LNG" }
                ]
              : [])
          ]
        }
      })
  })),
  // Release review 2, WS1 C1: type=log is every logged device value, GPS included.
  vrm_download_report: (["description", "format"] as const).map((via): Scenario => ({
    via,
    args: { idSite: SITE, type: "log", detail: "full", start: NOW_S - 3600, end: NOW_S },
    script: (fake) =>
      withZone(fake).onReports("GET", "/download", { body: gpsLogCsv(via), headers: { "content-type": "text/csv" } })
  }))
};

/** Tools that never return a VRM data attribute value, and why. */
const NO_ATTRIBUTE_VALUES: Readonly<Record<string, string>> = {
  vrm_capabilities: "server metadata",
  vrm_get_user_me: "the user's own profile",
  vrm_list_installations: "site list; position only via vrm_get_site_location",
  vrm_search_user_installations: "site list",
  vrm_find_site_id: "site ids and names",
  vrm_get_installation_tags: "tags",
  vrm_get_system_overview: "device list without values",
  vrm_get_live_status: "fixed codes (SoC, PV, load, grid, battery)",
  vrm_get_energy_summary: "kWh flow codes; any location code is dropped (toEnergySummaryDto)",
  vrm_site_health_check: "fixed health fields",
  vrm_get_alarm_log: "alarm events: names and enum states, no attribute values",
  vrm_get_data_attributes: "the catalogue: codes and units, no values",
  vrm_get_firmwares: "firmware files",
  vrm_get_dynamic_ess: "DESS schedule and prices",
  vrm_get_dynamic_ess_settings: "DESS settings",
  vrm_get_vehicle_dess_settings: "DESS vehicle settings",
  vrm_get_reset_forecasts: "forecast reset times",
  vrm_get_production_report: "fixed energy columns",
  vrm_get_alarms_report: "alarm rows: fields that name a position are dropped below exact (toAlarmRow)",
  vrm_get_site_location: "applies VRM_LOCATION_PRECISION itself (src/dto/location.ts)",
  vrm_get_gps_track: "applies VRM_LOCATION_PRECISION itself (src/dto/location.ts)",
  vrm_fleet_soc_overview: "fixed code bs",
  vrm_fleet_alarm_summary: "alarm counts",
  vrm_list_installation_users: "users (PII-masked)",
  vrm_list_user_invites: "invites (PII-masked)",
  vrm_list_groups: "groups",
  vrm_list_access_tokens: "token names, never values"
};

/** Description wording that says a tool returns VRM data attribute values. */
const ATTRIBUTE_WORDING =
  /\blogged\b|\battribute values?\b|data-attribute values|\bdevice attributes?\b|\bdevice values?\b/i;

async function call(
  name: string,
  args: Record<string, unknown>,
  script: (fake: FakeVrm) => void,
  env: Record<string, string> = ENV
) {
  const server = testServer(env);
  script(server.fake);
  const { client, close } = await connectHttp(server.factory, "modern");
  try {
    return { server, result: await client.callTool({ name, arguments: args }) };
  } finally {
    await close();
  }
}

describe("location guard: every tool that returns VRM attributes", () => {
  it("classifies every listed tool as attribute-bearing or not", async () => {
    const server = testServer(ENV);
    const { client, close } = await connectHttp(server.factory, "modern");
    const { tools } = await client.listTools();
    await close();
    const listed = tools.map((tool) => tool.name).toSorted();
    const classified = [...Object.keys(ATTRIBUTE_TOOLS), ...Object.keys(NO_ATTRIBUTE_VALUES)].toSorted();
    expect(classified).toEqual(listed);
  });

  // Release review 2, NEW-2: vrm_download_report was exempt while its own description said it
  // returns "every logged device value". An exemption must not contradict the tool's description.
  it("exempts no tool whose description says it returns logged or attribute values", async () => {
    const tools = await listTools(ENV);
    const exempt = tools.filter((tool) => Object.hasOwn(NO_ATTRIBUTE_VALUES, tool.name));
    expect(exempt).toHaveLength(Object.keys(NO_ATTRIBUTE_VALUES).length);
    const contradicted = exempt
      .filter((tool) => ATTRIBUTE_WORDING.test(tool.description ?? ""))
      .map((tool) => tool.name);
    expect(contradicted, "move these to ATTRIBUTE_TOOLS with a position scenario").toEqual([]);
    // The wording check is live: it flags the attribute-bearing tools that say so.
    const flagged = tools.filter((tool) => ATTRIBUTE_WORDING.test(tool.description ?? "")).map((tool) => tool.name);
    expect(flagged).toEqual(
      expect.arrayContaining(["vrm_download_report", "vrm_get_diagnostics", "vrm_search_installations_by_attribute"])
    );
  });

  const cases = Object.entries(ATTRIBUTE_TOOLS).flatMap(([name, scenarios]) =>
    scenarios.map((scenario) => [name, scenario.via, scenario] as const)
  );

  it.each(cases)("%s: no coordinate survives at precision none (position by %s)", async (name, _via, scenario) => {
    const { server, result } = await call(name, scenario.args, scenario.script);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(server.fake.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toMatch(COORDINATE);
    const data = (result.structuredContent as { data: Record<string, unknown> }).data;
    // Each DTO says what it held back: a count, the withheld codes, or (widgets) a note.
    const said =
      (typeof data.locationWithheld === "number" && data.locationWithheld > 0) ||
      (Array.isArray(data.withheldCodes) && data.withheldCodes.length > 0) ||
      String(data.note).includes("location") ||
      String(data.message).includes("location");
    expect(said, "the result says what it withheld").toBe(true);
  });

  it.each(cases)(
    "%s: nothing finer than city precision survives at city (position by %s)",
    async (name, _via, scenario) => {
      const { result } = await call(name, scenario.args, scenario.script, { ...ENV, VRM_LOCATION_PRECISION: "city" });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(JSON.stringify(result)).not.toMatch(FINER_THAN_CITY);
    }
  );

  it.each(cases)(
    "%s: the fixture really carries the position (exact shows it, by %s)",
    async (name, _via, scenario) => {
      const { result } = await call(name, scenario.args, scenario.script, { ...ENV, VRM_LOCATION_PRECISION: "exact" });
      expect(JSON.stringify(result.structuredContent)).toMatch(COORDINATE);
    }
  );

  it.each(["vrm_get_stats", "vrm_get_overall_stats"])(
    "%s refuses location attributeCodes before any VRM request below exact (NEW-1)",
    async (name) => {
      for (const precision of ["none", "city"]) {
        const { server, result } = await call(
          name,
          { idSite: SITE, type: "custom", attributeCodes: ["bs", "lt", "LG"] },
          () => undefined,
          { ...ENV, VRM_LOCATION_PRECISION: precision }
        );
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toMatch(/attributeCodes lt, LG are location data/);
        expect(server.fake.requests).toHaveLength(0);
      }
    }
  );
});

describe("location guard: DTO modules use the shared classifier (WS1 F6)", () => {
  const DTO_DIR = join(import.meta.dirname, "..", "src", "dto");
  /** Text that shows a module maps VRM data attributes. */
  const HANDLES_ATTRIBUTES = /formatWithUnit|idDataAttribute|attributeCodes|"value_"/;
  const IMPORTS_CLASSIFIER =
    /import\s*\{[^}]*\b(locationAttributeKind|isLocationAttribute)\b[^}]*\}\s*from\s*"\.\/location\.js"/;
  const modules = readdirSync(DTO_DIR).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));

  it("finds the attribute-handling modules (the scan is not vacuous)", () => {
    const handling = modules.filter((file) => HANDLES_ATTRIBUTES.test(readFileSync(join(DTO_DIR, file), "utf8")));
    expect(handling).toEqual(
      expect.arrayContaining(["alarms.ts", "diagnostics.ts", "fleet.ts", "stats.ts", "widgets.ts"])
    );
  });

  it.each(modules.filter((file) => file !== "location.ts"))(
    "%s imports the classifier if it handles attributes",
    (file) => {
      const text = readFileSync(join(DTO_DIR, file), "utf8");
      if (!HANDLES_ATTRIBUTES.test(text)) return;
      expect(text, `${file} maps VRM attributes but does not import the classifier`).toMatch(IMPORTS_CLASSIFIER);
      expect(text, `${file} keeps its own lt/lg list`).not.toMatch(/new Set\(\[\s*"lt"/);
    }
  );
});
