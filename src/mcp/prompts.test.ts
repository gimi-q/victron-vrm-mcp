/**
 * Prompt unit tests: every rendered tool call is valid input for that tool, every tool named
 * exists, steps adapt to the enabled tools, and the full texts are pinned by snapshot.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { registrationHost } from "../../test/support/host.js";
import { registerAllDomains } from "../tools/index.js";
import { createExtrasContext } from "./context.js";
import { COMMON_RULES, PROMPTS, definePrompt, promptResult, registerPrompts } from "./prompts.js";
import type { ExtrasContext } from "./context.js";
import type { VrmPrompt } from "./prompts.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const NOW_S = NOW / 1000;
const SITE = 151734;

function contextWith(enabled: readonly string[] | "all", allowed?: readonly number[]): ExtrasContext {
  const host = registrationHost();
  registerAllDomains(host);
  host.enabled = new Set(enabled === "all" ? host.queued.map((def) => def.name) : enabled);
  return createExtrasContext({ ...host, deps: { ...host.deps, now: () => NOW } }, allowed);
}

const ALL = contextWith("all");
const byName = (name: string): VrmPrompt => PROMPTS.find((prompt) => prompt.name === name)!;

/** The `N. tool {json}` lines of a rendered prompt. */
function calls(text: string): { tool: string; args: Record<string, unknown> }[] {
  return [...text.matchAll(/^\d+\. (vrm_[a-z0-9_]+) (\{.*\})$/gm)].map((match) => ({
    tool: match[1]!,
    args: JSON.parse(match[2]!) as Record<string, unknown>
  }));
}

const ARGS: Record<string, Record<string, string>> = {
  vrm_daily_health_check: { idSite: String(SITE) },
  vrm_fault_triage: { idSite: String(SITE), days: "3" },
  vrm_energy_report: { idSite: String(SITE), preset: "last7d" },
  vrm_fleet_soc_overview: { maxSites: "5" },
  vrm_dess_plan_explainer: { idSite: String(SITE) }
};

describe("prompt catalogue", () => {
  it("has the five prompts, each with arguments and plain ASCII text", () => {
    expect(PROMPTS.map((prompt) => prompt.name)).toEqual(Object.keys(ARGS));
    for (const prompt of PROMPTS) {
      const text = [prompt.title, prompt.description, prompt.render(ARGS[prompt.name]!, ALL)].join("\n");
      expect(text, prompt.name).toMatch(/^[\x20-\x7e\n]*$/);
      expect(prompt.description.length, prompt.name).toBeGreaterThan(60);
    }
    expect(COMMON_RULES).toHaveLength(3);
  });

  it("names only tools that exist in the registry", () => {
    const registered = new Set(ALL.host.queued.map((def) => def.name));
    for (const prompt of PROMPTS) {
      expect(prompt.tools.length, prompt.name).toBeGreaterThan(0);
      for (const tool of prompt.tools) expect(registered, `${prompt.name} names ${tool}`).toContain(tool);
    }
  });

  it("renders every call with arguments the tool accepts", () => {
    for (const prompt of PROMPTS) {
      const rendered = calls(prompt.render(ARGS[prompt.name]!, ALL));
      expect(new Set(rendered.map((call) => call.tool)), prompt.name).toEqual(new Set(prompt.tools));
      for (const call of rendered) {
        const def = ALL.host.queued.find((item) => item.name === call.tool)!;
        const args = call.args.idSite === "<idSite from step 1>" ? { ...call.args, idSite: SITE } : call.args;
        const parsed = def.input.safeParse(args);
        expect(parsed.success, `${prompt.name} -> ${call.tool}: ${parsed.error?.message}`).toBe(true);
      }
    }
  });

  it.each(PROMPTS.map((prompt) => [prompt.name]))("pins the full text of %s", (name) => {
    expect(byName(name).render(ARGS[name]!, ALL)).toMatchSnapshot();
  });
});

describe("arguments", () => {
  it("computes windows from the server clock and fills defaults", () => {
    const health = calls(byName("vrm_daily_health_check").render({ idSite: "7" }, ALL));
    expect(health).toEqual([
      { tool: "vrm_get_system_overview", args: { idSite: 7 } },
      { tool: "vrm_get_diagnostics", args: { idSite: 7, count: 1000, staleAfterS: 1800 } },
      { tool: "vrm_get_alarm_log", args: { idSite: 7, start: NOW_S - 86_400 } },
      { tool: "vrm_get_overall_stats", args: { idSite: 7, type: "kwh" } }
    ]);
    const stale = byName("vrm_daily_health_check").render({ idSite: "7", staleMinutes: "45" }, ALL);
    expect(calls(stale)[1]?.args.staleAfterS).toBe(2700);
    expect(stale).toContain("logged in the last 45 minutes");

    expect(calls(byName("vrm_fault_triage").render({ idSite: "7" }, ALL))[0]?.args).toEqual({
      idSite: 7,
      start: NOW_S - 7 * 86_400
    });
    expect(calls(byName("vrm_fault_triage").render({ idSite: "7", days: "2" }, ALL))[0]?.args.start).toBe(
      NOW_S - 2 * 86_400
    );
    expect(byName("vrm_fleet_soc_overview").render({}, ALL)).toContain("up to 20 VRM sites");
  });

  it("reports single days per hour and longer periods per day", () => {
    const stats = (raw: Record<string, string>) => calls(byName("vrm_energy_report").render(raw, ALL))[0]?.args;
    expect(stats({ idSite: "7" })).toEqual({
      idSite: 7,
      type: "kwh",
      preset: "yesterday",
      interval: "hours",
      detail: "summary"
    });
    expect(stats({ idSite: "7", preset: "today", type: "solar_yield" })).toMatchObject({
      preset: "today",
      type: "solar_yield",
      interval: "hours"
    });
    for (const preset of ["last7d", "thisMonth", "lastMonth"]) {
      expect(stats({ idSite: "7", preset })?.interval, preset).toBe("days");
    }
    expect(byName("vrm_energy_report").render({ idSite: "7", preset: "thisMonth" }, ALL)).toContain("lowest day.");
  });

  it("refuses sites outside the allowlist and malformed ids with a VrmError", () => {
    const limited = contextWith("all", [7]);
    expect(() => byName("vrm_daily_health_check").render({ idSite: "8" }, limited)).toThrow(
      expect.objectContaining({ code: "site_not_allowed" })
    );
    expect(() => byName("vrm_dess_plan_explainer").render({}, limited)).toThrow(
      expect.objectContaining({ code: "bad_request" })
    );
    expect(calls(byName("vrm_daily_health_check").render({ idSite: "7" }, limited))[0]?.args).toEqual({ idSite: 7 });
  });

  it("turns render failures into -32602 errors with the code in data", () => {
    const limited = contextWith("all", [7]);
    expect(() => promptResult(byName("vrm_fault_triage"), { idSite: "8" }, limited)).toThrow(
      expect.objectContaining({ code: -32602, data: expect.objectContaining({ code: "site_not_allowed" }) })
    );
    const result = promptResult(byName("vrm_fault_triage"), { idSite: "7" }, limited);
    expect(result.description).toBe(byName("vrm_fault_triage").description);
    expect(result.messages).toEqual([
      { role: "user", content: { type: "text", text: byName("vrm_fault_triage").render({ idSite: "7" }, limited) } }
    ]);
  });
});

describe("enabled tools", () => {
  it("serves only prompts whose required steps have an enabled tool", () => {
    const served = (enabled: readonly string[]) =>
      PROMPTS.filter((prompt) => prompt.available(contextWith(enabled))).map((prompt) => prompt.name);
    expect(served([])).toEqual([]);
    expect(served(["vrm_get_system_overview"])).toEqual(["vrm_daily_health_check"]);
    expect(served(["vrm_list_installations"])).toEqual([]);
    expect(served(["vrm_list_installations", "vrm_get_stats"])).toEqual([
      "vrm_energy_report",
      "vrm_fleet_soc_overview"
    ]);
    expect(served(["vrm_get_alarm_log", "vrm_get_dynamic_ess_settings"])).toEqual([
      "vrm_fault_triage",
      "vrm_dess_plan_explainer"
    ]);
  });

  it("lists steps it cannot serve with the toolset that would, and renumbers the rest", () => {
    const text = byName("vrm_daily_health_check").render(
      { idSite: "7" },
      contextWith(["vrm_get_system_overview", "vrm_get_overall_stats"])
    );
    expect(calls(text).map((call) => call.tool)).toEqual(["vrm_get_system_overview", "vrm_get_overall_stats"]);
    expect(text).toContain("2. vrm_get_overall_stats");
    expect(text).toContain(
      [
        "Not enabled on this server, so skip these and say so in your answer:",
        "- The latest value of every attribute with its age (ageS) and a stale flag; note staleCount. Needs vrm_get_diagnostics (toolset diagnostics).",
        "- Alarms and faults of the last 24 hours, active ones first. Needs vrm_get_alarm_log (toolset alarms)."
      ].join("\n")
    );
    expect(byName("vrm_daily_health_check").render({ idSite: "7" }, ALL)).not.toContain("Not enabled");
  });

  it("prefers the first enabled alternative and names unknown tools as not installed", () => {
    const prompt = definePrompt<{ n: number }>({
      name: "vrm_test",
      title: "Test",
      description: "Test prompt",
      argsSchema: () => z.object({}),
      input: () => ({ n: 1 }),
      goal: () => "Goal.",
      steps: [
        {
          required: true,
          what: () => "First.",
          calls: [
            { tool: "vrm_missing_tool", args: () => ({ a: 1 }) },
            { tool: "vrm_get_user_me", args: (input) => ({ n: input.n }) }
          ]
        },
        { what: () => "Second.", calls: [{ tool: "vrm_other_missing", args: () => ({}) }] }
      ],
      report: () => ["Report."]
    });
    expect(prompt.tools).toEqual(["vrm_missing_tool", "vrm_get_user_me", "vrm_other_missing"]);
    expect(prompt.available(contextWith(["vrm_missing_tool"]))).toBe(true);
    expect(prompt.render({}, contextWith(["vrm_get_user_me"]))).toBe(
      [
        "Goal.",
        "",
        "Call these tools in this order:",
        '1. vrm_get_user_me {"n":1}',
        "   First.",
        "",
        "Not enabled on this server, so skip these and say so in your answer:",
        "- Second. Needs vrm_other_missing (toolset not installed).",
        "",
        "Then answer:",
        "- Report.",
        "",
        "Rules:",
        ...COMMON_RULES.map((rule) => `- ${rule}`)
      ].join("\n")
    );
  });
});

describe("registerPrompts", () => {
  const capabilities = (server: McpServer) => server.server.getCapabilities();

  it("registers the served prompts and declares prompts without listChanged", () => {
    const server = new McpServer({ name: "t", version: "0" });
    expect(registerPrompts(server, contextWith(["vrm_get_system_overview"]))).toEqual(["vrm_daily_health_check"]);
    expect(capabilities(server).prompts).toEqual({ listChanged: false });
    expect(capabilities(server).completions).toEqual({});
  });

  it("declares no prompts capability when no prompt can be served", () => {
    const server = new McpServer({ name: "t", version: "0" });
    expect(registerPrompts(server, contextWith([]))).toEqual([]);
    expect(capabilities(server)).not.toHaveProperty("prompts");
  });
});
