import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { AlarmLogResponse, AlarmRulesResponse } from "../vrm/endpoints/alarms.js";
import { toAlarmEventDto, toAlarmLogDto, toAlarmRulesDto } from "./alarms.js";
import type { AlarmLogRecord } from "../vrm/endpoints/alarms.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const NOW_S = NOW / 1000;
const record = (fields: Partial<AlarmLogRecord>): AlarmLogRecord => ({ idAlarm: 1, started: NOW_S - 600, ...fields });

describe("toAlarmEventDto", () => {
  it("maps a cleared event and blanks empty strings to null", () => {
    const dto = toAlarmEventDto(
      record({
        cleared: NOW_S - 300,
        isActive: 0,
        customName: " ",
        device: "",
        description: "",
        nameEnum: "",
        type: 2
      }),
      "UTC",
      NOW
    );
    expect(dto).toMatchObject({
      active: false,
      durationS: 300,
      deviceName: null,
      device: null,
      description: null,
      value: null,
      type: "2",
      instance: null,
      idDataAttribute: null
    });
  });

  it("reports a missing or null alarm type as null", () => {
    expect(toAlarmEventDto(record({}), "UTC", NOW).type).toBeNull();
    expect(toAlarmEventDto(record({ type: null }), "UTC", NOW).type).toBeNull();
    expect(toAlarmEventDto(record({ type: "float" }), "UTC", NOW).type).toBe("float");
  });

  it("decides active from isActive, falling back to a missing cleared time", () => {
    expect(toAlarmEventDto(record({ isActive: true }), "UTC", NOW).active).toBe(true);
    expect(toAlarmEventDto(record({ isActive: 1 }), "UTC", NOW).active).toBe(true);
    expect(toAlarmEventDto(record({ isActive: 0 }), "UTC", NOW).active).toBe(false);
    expect(toAlarmEventDto(record({ isActive: false, cleared: null }), "UTC", NOW).active).toBe(false);
    expect(toAlarmEventDto(record({}), "UTC", NOW).active).toBe(true);
    expect(toAlarmEventDto(record({ isActive: null, cleared: null }), "UTC", NOW).active).toBe(true);
    expect(toAlarmEventDto(record({ cleared: NOW_S }), "UTC", NOW).active).toBe(false);
  });

  it("runs an active event's duration to now and leaves an inactive open event without one", () => {
    expect(toAlarmEventDto(record({ isActive: 1 }), "UTC", NOW).durationS).toBe(600);
    expect(toAlarmEventDto(record({ isActive: 0, cleared: null }), "UTC", NOW).durationS).toBeNull();
  });

  it("reads millisecond timestamps and rejects implausible or reversed ones", () => {
    const ms = toAlarmEventDto(record({ started: NOW - 2000, cleared: NOW, isActive: 0 }), "UTC", NOW);
    expect(ms.durationS).toBe(2);
    expect(ms.started).toBe("2026-12-07T11:59:58+00:00");
    const bad = toAlarmEventDto(record({ started: 12, cleared: NOW_S }), "UTC", NOW);
    expect(bad).toMatchObject({ started: null, durationS: null });
    expect(toAlarmEventDto(record({ cleared: NOW_S - 900 }), "UTC", NOW).durationS).toBeNull();
    expect(toAlarmEventDto(record({ cleared: NOW_S - 600 }), "UTC", NOW).durationS).toBe(0);
  });
});

describe("toAlarmLogDto", () => {
  const options = { idSite: 7, page: 1, count: 2, timeZone: "UTC", nowMs: NOW };

  it("orders active first, then newest first, keeping VRM order on ties and unknown starts last", () => {
    const raw = {
      total: 5,
      records: [
        record({ idAlarm: 1, started: NOW_S - 50, cleared: NOW_S - 10 }),
        record({ idAlarm: 2, started: NOW_S - 100, isActive: 1 }),
        record({ idAlarm: 3, started: 5, cleared: NOW_S }),
        record({ idAlarm: 4, started: NOW_S - 50, cleared: NOW_S - 20 }),
        record({ idAlarm: 5, started: NOW_S - 20, cleared: NOW_S - 1 })
      ]
    };
    const dto = toAlarmLogDto(raw, options);
    expect(dto.events.map((event) => event.idAlarm)).toEqual([2, 5, 1, 4, 3]);
    expect(dto.activeCount).toBe(1);
    expect(dto.paging).toEqual({ page: 1, count: 2, total: 5, nextPage: 2 });
  });

  it("sorts by instant, not by local text, across a DST fall-back", () => {
    // 00:30Z is 02:30+02:00; 01:10Z is 02:10+01:00, newer although its local text sorts first.
    const earlier = Date.UTC(2026, 9, 25, 0, 30) / 1000;
    const later = Date.UTC(2026, 9, 25, 1, 10) / 1000;
    const raw = {
      total: 2,
      records: [
        record({ idAlarm: 1, started: earlier, cleared: later }),
        record({ idAlarm: 2, started: later, cleared: later + 60 })
      ]
    };
    const dto = toAlarmLogDto(raw, { ...options, timeZone: "Europe/Amsterdam" });
    expect(dto.events.map((event) => [event.idAlarm, event.started])).toEqual([
      [2, "2026-10-25T02:10:00+01:00"],
      [1, "2026-10-25T02:30:00+02:00"]
    ]);
  });

  it("maps the demo fixture without loss of events", () => {
    const raw = AlarmLogResponse.parse(loadFixture("alarms", "alarm-log").body);
    const dto = toAlarmLogDto({ records: raw.records, total: raw.num_records ?? null }, { ...options, count: 100 });
    expect(dto.events.map((event) => event.idAlarm)).toEqual(raw.records.map((r) => r.idAlarm));
  });
});

describe("toAlarmRulesDto", () => {
  it("joins the spec example's rules with attributes and devices", () => {
    const dto = toAlarmRulesDto(AlarmRulesResponse.parse(loadFixture("alarms", "rules").body), 9, "none");
    expect(dto.rules.map((rule) => [rule.code, rule.device, rule.enabled])).toEqual([
      ["bv", "Gateway", true],
      ["bPOR", "Roof MPPT", true]
    ]);
    expect(dto.notifiedUserCount).toBe(1);
  });

  it("copes with missing attributes, devices, users and odd values", () => {
    const dto = toAlarmRulesDto(
      AlarmRulesResponse.parse({
        success: true,
        alarms: [
          { idDataAttribute: 1, AlarmEnabled: "1", NotifyAfterSeconds: "30", enumValues: [1, "2", "x"] },
          { idDataAttribute: 2, instance: 3, alarmEnabled: 0, highAlarm: "" },
          { idDataAttribute: 3, instance: 1 }
        ],
        attributes: [
          { idDataAttribute: 2, code: "", idDeviceType: 5 },
          { idDataAttribute: 3, idDeviceType: null }
        ],
        devices: [
          { instance: 3, idDeviceType: 6, deviceName: "Other type" },
          { instance: 4, idDeviceType: 5, deviceName: "Other instance" },
          { instance: 1, deviceName: "No type" }
        ]
      }),
      9,
      "exact"
    );
    expect(dto.rules).toEqual([
      expect.objectContaining({
        code: null,
        device: null,
        instance: null,
        enabled: true,
        notifyAfterS: 30,
        enumValues: [1, 2]
      }),
      expect.objectContaining({
        code: null,
        device: null,
        instance: 3,
        enabled: false,
        notifyAfterS: null,
        highAlarm: null
      }),
      expect.objectContaining({ device: null, instance: 1, enabled: false, enumValues: null })
    ]);
    expect(dto.notifiedUserCount).toBe(0);
  });

  it("maps rules when VRM sends no attribute or device lists", () => {
    const dto = toAlarmRulesDto(
      AlarmRulesResponse.parse({ success: true, alarms: [{ idDataAttribute: 4, instance: 0 }] }),
      2,
      "exact"
    );
    expect(dto.rules).toEqual([expect.objectContaining({ idDataAttribute: 4, code: null, unit: null, device: null })]);
  });

  it("prefers the device's custom name, then its device name", () => {
    const raw = (devices: object[]) =>
      AlarmRulesResponse.parse({
        success: true,
        alarms: [{ idDataAttribute: 1 }],
        attributes: [{ idDataAttribute: 1, idDeviceType: 0 }],
        devices
      });
    expect(
      toAlarmRulesDto(raw([{ idDeviceType: 0, deviceName: "Gateway", customName: "" }]), 1, "exact").rules[0]?.device
    ).toBe("Gateway");
    expect(
      toAlarmRulesDto(raw([{ idDeviceType: 0, deviceName: "Gateway", customName: "Shed" }]), 1, "exact").rules[0]
        ?.device
    ).toBe("Shed");
    expect(toAlarmRulesDto(raw([{ idDeviceType: 0, instance: 0 }]), 1, "exact").rules[0]?.device).toBeNull();
  });

  it("never matches a device when the attribute has no device type", () => {
    const dto = toAlarmRulesDto(
      AlarmRulesResponse.parse({
        success: true,
        alarms: [{ idDataAttribute: 1 }],
        attributes: [{ idDataAttribute: 1, idDeviceType: null }],
        devices: [{ idDeviceType: null, deviceName: "Untyped" }]
      }),
      1,
      "exact"
    );
    expect(dto.rules[0]?.device).toBeNull();
  });
});

describe("toAlarmRulesDto location policy (ADR-005)", () => {
  // A geofence-style rule: thresholds on latitude/longitude are positions.
  const raw = AlarmRulesResponse.parse({
    success: true,
    alarms: [
      { idDataAttribute: 1, lowAlarm: 47.123456, highAlarm: 47.654321, lowAlarmHysteresis: 0.001 },
      { idDataAttribute: 2, lowAlarm: 8.654321, highAlarm: 8.987654 },
      { idDataAttribute: 3, highAlarm: 1234.5 },
      { idDataAttribute: 4, lowAlarm: 11.5, highAlarm: 15 }
    ],
    attributes: [
      { idDataAttribute: 1, code: "lt", formatWithUnit: "%.5F LAT" },
      { idDataAttribute: 2, code: "x2", description: "Longitude" },
      { idDataAttribute: 3, code: "x3", description: "GPS altitude" },
      { idDataAttribute: 4, code: "bv", formatWithUnit: "%.2F V" }
    ]
  });

  it("hides every location rule at none and counts it", () => {
    const dto = toAlarmRulesDto(raw, 1, "none");
    expect(dto.rules.map((rule) => rule.idDataAttribute)).toEqual([4]);
    expect(dto.locationWithheld).toBe(3);
    expect(JSON.stringify(dto)).not.toMatch(/47\.|8\.6|8\.9|1234/);
  });

  it("rounds latitude and longitude thresholds at city and still hides altitude", () => {
    const dto = toAlarmRulesDto(raw, 1, "city");
    expect(dto.rules.map((rule) => [rule.idDataAttribute, rule.lowAlarm, rule.highAlarm])).toEqual([
      [1, 47.12, 47.65],
      [2, 8.65, 8.99],
      [4, 11.5, 15]
    ]);
    expect(dto.rules[0]?.lowAlarmHysteresis).toBe(0.001);
    expect(dto.locationWithheld).toBe(1);
  });

  it("withholds a rule whose attribute VRM did not identify, below exact (fail closed)", () => {
    const unidentified = AlarmRulesResponse.parse({
      success: true,
      alarms: [
        { idDataAttribute: 7, lowAlarm: 47.123456 },
        { idDataAttribute: 8, highAlarm: 8.654321 },
        { idDataAttribute: 4, lowAlarm: 11.5 }
      ],
      attributes: [
        { idDataAttribute: 8, code: " ", formatWithUnit: "%.5F" },
        { idDataAttribute: 4, code: "bv" }
      ]
    });
    for (const precision of ["none", "city"] as const) {
      const dto = toAlarmRulesDto(unidentified, 1, precision);
      expect(dto.rules.map((rule) => rule.idDataAttribute)).toEqual([4]);
      expect(dto.locationWithheld).toBe(2);
    }
    expect(toAlarmRulesDto(unidentified, 1, "exact").rules).toHaveLength(3);
    // Identified by description alone is enough.
    const described = AlarmRulesResponse.parse({
      success: true,
      alarms: [{ idDataAttribute: 9, lowAlarm: 3 }],
      attributes: [{ idDataAttribute: 9, description: "Tank level" }]
    });
    expect(toAlarmRulesDto(described, 1, "none").rules).toHaveLength(1);
  });

  it("returns every rule unchanged at exact", () => {
    const dto = toAlarmRulesDto(raw, 1, "exact");
    expect(dto.rules.map((rule) => rule.lowAlarm)).toEqual([47.123456, 8.654321, null, 11.5]);
    expect(dto.locationWithheld).toBe(0);
  });
});
