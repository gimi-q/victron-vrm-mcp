import { describe, expect, it } from "vitest";
import type * as z from "zod";
import {
  SETTINGS_BODY_KEYS,
  addTagTool,
  cleanText,
  removeTagTool,
  resetForecastsTool,
  setFavoriteTool,
  updateSiteSettingsTool
} from "./site.js";
import type { ToolConfig } from "../registry.js";

const CONFIG: ToolConfig = { maxOutputBytes: 100_000, exposePii: false, locationPrecision: "none" };

describe("cleanText", () => {
  it("accepts visible text and rejects invisible, control and reordering characters", () => {
    expect(cleanText("Cabin, winter 2026 (north) \u00E9t\u00E9 \u{1F600}")).toBe(true);
    for (const bad of ["a\u202Eb", "a\u200Bb", "a\u0000b", "a\u0007b", "a\nb", "\u{E0041}"])
      expect(cleanText(bad)).toBe(false);
  });

  it("never cuts long text, so a long value is checked, not truncated", () => {
    expect(cleanText("x".repeat(5000))).toBe(true);
  });
});

describe("tags", () => {
  const input = addTagTool.input;

  it("accept 1 to 64 clean characters without outer spaces", () => {
    expect(input.safeParse({ idSite: 1, tag: "Roof PV" }).success).toBe(true);
    expect(input.safeParse({ idSite: 1, tag: "x".repeat(64) }).success).toBe(true);
    for (const tag of ["", "x".repeat(65), " lead", "trail ", "tab\tin", "bidi\u202E"]) {
      expect(input.safeParse({ idSite: 1, tag }).success, JSON.stringify(tag)).toBe(false);
    }
  });

  it("observe only the user tags and send source user", () => {
    expect(addTagTool.observe({ idSite: 1, tag: "a" }, ["a", "b"])).toEqual({ tagged: true });
    expect(removeTagTool.observe({ idSite: 1, tag: "c" }, ["a"])).toEqual({ tagged: false });
    expect(addTagTool.plan({ idSite: 1, tag: "a" }, [], { tagged: false }, CONFIG)).toEqual({
      action: 'add the user tag "a"',
      desired: { tagged: true },
      request: { route: "write.tagAdd", body: { tag: "a", source: "user" } }
    });
    expect(removeTagTool.plan({ idSite: 1, tag: "a" }, ["a"], { tagged: true }, CONFIG)).toEqual({
      action: 'remove the user tag "a"',
      desired: { tagged: false },
      request: { route: "write.tagRemove", body: { tag: "a", source: "user" } }
    });
  });

  it("read the user tags, or none when VRM sends no user group", async () => {
    const vrm = (tags: Record<string, string[]>) => ({
      demo: false,
      request: () => Promise.reject(new Error("unused")),
      getJson: (_request: unknown, schema: z.ZodType) =>
        Promise.resolve({ data: schema.parse({ success: true, tags }) } as never)
    });
    expect(await addTagTool.read({ idSite: 1, tag: "a" }, vrm({ user: ["a"], team: ["t"] }), undefined)).toEqual(["a"]);
    expect(await addTagTool.read({ idSite: 1, tag: "a" }, vrm({ team: ["t"] }), undefined)).toEqual([]);
  });

  it("are described accurately", () => {
    expect(addTagTool).toMatchObject({ name: "vrm_add_installation_tag", destructive: false, idempotent: true });
    expect(removeTagTool).toMatchObject({ name: "vrm_remove_installation_tag", destructive: true, idempotent: true });
    expect(removeTagTool.title).toBe("Remove a tag from a site");
    expect(addTagTool.title).toBe("Add a tag to a site");
  });
});

describe("vrm_set_favorite", () => {
  it("cannot be read back, so it is never verified", async () => {
    expect(await setFavoriteTool.read({ idSite: 1, favorite: true }, undefined as never, undefined)).toBeNull();
    expect(setFavoriteTool.observe({ idSite: 1, favorite: true }, null)).toEqual({ favorite: null });
    expect(setFavoriteTool.verify?.({}, {}, undefined as never)).toBeNull();
  });

  it("sends 1 to mark and 0 to unmark", () => {
    expect(setFavoriteTool.plan({ idSite: 1, favorite: true }, null, { favorite: null }, CONFIG)).toEqual({
      action: "mark it as a favourite",
      desired: { favorite: true },
      request: { route: "write.favorite", body: { favorite: 1 } }
    });
    expect(setFavoriteTool.plan({ idSite: 1, favorite: false }, null, { favorite: null }, CONFIG)).toMatchObject({
      action: "remove its favourite mark",
      request: { body: { favorite: 0 } }
    });
  });
});

describe("vrm_reset_forecasts", () => {
  it("shows the last reset in UTC, or not set when there was none", () => {
    expect(resetForecastsTool.observe({ idSite: 1, resetType: "solar" }, 0)).toEqual({ lastReset: null });
    expect(resetForecastsTool.observe({ idSite: 1, resetType: "solar" }, 1)).toEqual({
      lastReset: "1970-01-01T00:00:01.000Z"
    });
  });

  it("is verified only when the reset time moved forward", () => {
    const verify = resetForecastsTool.verify!;
    const plan = undefined as never;
    expect(verify({ lastReset: null }, { lastReset: "2026-01-01T00:00:00.000Z" }, plan)).toBe(true);
    expect(verify({ lastReset: "2026-01-01T00:00:00.000Z" }, { lastReset: "2026-01-02T00:00:00.000Z" }, plan)).toBe(
      true
    );
    expect(verify({ lastReset: "2026-01-01T00:00:00.000Z" }, { lastReset: "2026-01-01T00:00:00.000Z" }, plan)).toBe(
      false
    );
    expect(verify({ lastReset: "2026-01-02T00:00:00.000Z" }, { lastReset: "2026-01-01T00:00:00.000Z" }, plan)).toBe(
      false
    );
    expect(verify({ lastReset: null }, { lastReset: null }, plan)).toBe(false);
  });

  it("names the forecast and what the reset does", () => {
    expect(resetForecastsTool.plan({ idSite: 1, resetType: "solar" }, 0, { lastReset: null }, CONFIG)).toEqual({
      action: "reset its solar forecast",
      desired: { lastReset: "now" },
      request: { route: "write.resetForecasts", body: { resetType: "solar" } },
      effects: [
        "VRM ignores all solar history before now; forecasts start over as for a new site and are less accurate until new data builds up."
      ]
    });
  });
});

describe("vrm_update_site_settings", () => {
  const current = { name: "Boat", notes: null, noDataAlarmTimeout: 600, realtimeUpdates: false };

  it("maps the tool's names to VRM's", () => {
    expect(SETTINGS_BODY_KEYS).toEqual({
      name: "description",
      notes: "notes",
      noDataAlarmTimeout: "noDataAlarmTimeout",
      realtimeUpdates: "realtimeUpdates"
    });
  });

  it("plans only the given fields and sends only the ones that change", () => {
    expect(
      updateSiteSettingsTool.plan(
        { idSite: 1, name: "Boat", notes: "", noDataAlarmTimeout: 900, realtimeUpdates: true },
        undefined,
        current,
        CONFIG
      )
    ).toEqual({
      action: "update its settings",
      desired: { name: "Boat", notes: "", noDataAlarmTimeout: 900, realtimeUpdates: true },
      request: { route: "write.settings", body: { notes: "", noDataAlarmTimeout: 900, realtimeUpdates: true } }
    });
    expect(updateSiteSettingsTool.plan({ idSite: 1, name: "Barn" }, undefined, {}, CONFIG).request.body).toEqual({
      description: "Barn"
    });
    expect(updateSiteSettingsTool.plan({ idSite: 1 }, undefined, current, CONFIG).desired).toEqual({});
  });

  it("observes the record, or nothing when the site is gone", () => {
    const observe = (record: unknown) => updateSiteSettingsTool.observe({ idSite: 1 }, record as never);
    expect(observe({ idSite: 1, name: "B", notes: "n", noDataAlarmTimeout: 60, realtimeUpdates: 1 })).toEqual({
      name: "B",
      notes: "n",
      noDataAlarmTimeout: 60,
      realtimeUpdates: true
    });
    expect(observe({ idSite: 1, name: "B", realtimeUpdates: 0 })).toMatchObject({
      notes: null,
      realtimeUpdates: false
    });
    expect(observe({ idSite: 1, name: "B", realtimeUpdates: null })).toMatchObject({ realtimeUpdates: null });
    expect(observe(undefined)).toEqual({ name: null, notes: null, noDataAlarmTimeout: null, realtimeUpdates: null });
  });

  it("validates names and notes, allowing newlines and tabs only in notes", () => {
    const parse = (fields: Record<string, unknown>) =>
      updateSiteSettingsTool.input.safeParse({ idSite: 1, ...fields }).success;
    expect(parse({ name: "Barn", notes: "line 1\n\tline 2\r\nline 3" })).toBe(true);
    expect(parse({ notes: "x".repeat(2000) })).toBe(true);
    for (const bad of [
      { name: "" },
      { name: " Barn" },
      { name: "a\nb" },
      { notes: "bidi\u202E" },
      { notes: "x".repeat(2001) }
    ]) {
      expect(parse(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(parse({ noDataAlarmTimeout: 299 })).toBe(false);
    expect(parse({ noDataAlarmTimeout: 2_592_001 })).toBe(false);
  });
});
