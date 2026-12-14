/**
 * Every write tool (ADR-012) on every protocol era and transport, approved by a scripted human.
 * Modern clients approve through input_required round trips (stateless HTTP included); legacy
 * clients through elicitation/create, which only a connection with initialize state can carry
 * (stdio). Stateless legacy HTTP must refuse with an actionable error and write nothing.
 */
import { describe, expect, it } from "vitest";
import { loadFixture } from "./support/fixtures.js";
import { ERAS, TRANSPORTS } from "./support/clients.js";
import { SITE, callWrite, errorOf, writesSent } from "./support/write.js";
import { assertMatchesOutputSchema } from "./support/contract.js";
import type { FakeReply, FakeVrm } from "./support/fake-vrm.js";

const path = (leaf: string) => `/installations/${SITE}/${leaf}`;
const LOG = loadFixture("alarms", "alarm-log").body as { records: Record<string, unknown>[] };
const RULES = loadFixture("alarms", "rules").body as { alarms: Record<string, unknown>[] };
const DESS = loadFixture("dess", "settings").body as { data: Record<string, unknown> };
const INSTALLATIONS = loadFixture("location", "installation-extended").body as { records: Record<string, unknown>[] };

interface Case {
  readonly args: Record<string, unknown>;
  /** The route the tool reads, and its answer before and after the write. */
  readonly read: readonly [string, unknown, unknown];
  readonly write: readonly [string, string];
}

const log = (isActive: number) => ({ ...LOG, records: [{ ...LOG.records[0], idAlarm: 77, isActive }] });
const rules = (alarms: unknown[]) => ({ ...RULES, alarms });
const tags = (user: string[]) => ({ success: true, tags: { user } });
const site = (name: string) => ({ success: true, records: [{ ...INSTALLATIONS.records[0], name }] });

const CASES: Readonly<Record<string, Case>> = {
  vrm_clear_alarm: {
    args: { idAlarm: 77 },
    read: [path("alarm-log"), log(1), log(0)],
    write: ["POST", path("clear-alarm")]
  },
  vrm_create_alarm_rule: {
    args: { idDataAttribute: 630, instance: 0, notifyAfterSeconds: 60, highAlarm: 15 },
    read: [
      path("alarms"),
      rules([]),
      rules([{ idDataAttribute: 630, instance: 0, AlarmEnabled: 1, NotifyAfterSeconds: 60, highAlarm: 15 }])
    ],
    write: ["POST", path("alarms")]
  },
  vrm_update_alarm_rule: {
    args: { idDataAttribute: 630, instance: 0, highAlarm: 15 },
    read: [path("alarms"), rules([RULES.alarms[0]]), rules([{ ...RULES.alarms[0], highAlarm: 15 }])],
    write: ["PUT", path("alarms")]
  },
  vrm_delete_alarm_rule: {
    args: { idDataAttribute: 630, instance: 0 },
    read: [path("alarms"), rules([RULES.alarms[0]]), rules([])],
    write: ["DELETE", path("alarms")]
  },
  vrm_add_installation_tag: {
    args: { tag: "winter" },
    read: [path("tags"), tags([]), tags(["winter"])],
    write: ["PUT", path("tags")]
  },
  vrm_remove_installation_tag: {
    args: { tag: "winter" },
    read: [path("tags"), tags(["winter"]), tags([])],
    write: ["DELETE", path("tags")]
  },
  vrm_set_favorite: {
    args: { favorite: true },
    read: [path("favorite-unused"), {}, {}],
    write: ["POST", path("favorite")]
  },
  vrm_reset_forecasts: {
    args: { resetType: "solar" },
    read: [path("reset-forecasts"), { success: true, last_reset: 0 }, { success: true, last_reset: 1_765_000_000 }],
    write: ["POST", path("reset-forecasts")]
  },
  vrm_update_site_settings: {
    args: { name: "Barn" },
    read: ["/users/22/installations", site("35ft Yacht"), site("Barn")],
    write: ["POST", path("settings")]
  },
  vrm_update_dynamic_ess_settings: {
    args: { isOn: false },
    read: [path("dynamic-ess-settings"), DESS, { ...DESS, data: { ...DESS.data, isOn: false } }],
    write: ["POST", path("dynamic-ess-settings")]
  }
};

/** Answers the read with the "before" body until the write was sent, then with "after". */
function script(fake: FakeVrm, testCase: Case): void {
  const [readPath, before, after] = testCase.read;
  const written = () => writesSent(fake).length > 0;
  fake
    .on("GET", readPath, (): FakeReply => ({ json: written() ? after : before }))
    .on(testCase.write[0], testCase.write[1], { json: { success: true, idSite: SITE } });
}

describe.each(TRANSPORTS)("%s transport", (transport) => {
  describe.each(ERAS)("%s client", (era) => {
    const canAsk = transport === "stdio" || era === "modern";

    it.each(Object.keys(CASES))(
      `%s ${canAsk ? "writes once after approval" : "refuses and writes nothing"}`,
      async (name) => {
        const testCase = CASES[name] as Case;
        const call = await callWrite(
          name,
          { idSite: SITE, ...testCase.args },
          {
            era,
            transport,
            script: (fake) => {
              script(fake, testCase);
            }
          }
        );
        if (!canAsk) {
          expect(errorOf(call).code).toBe("approval_required");
          expect(writesSent(call.server.fake)).toEqual([]);
          return;
        }
        expect(call.result.isError, JSON.stringify(call.result.content)).not.toBe(true);
        assertMatchesOutputSchema(call.tool, call.structured);
        expect(call.structured.data).toMatchObject({ outcome: "applied", approval: "elicitation" });
        expect(call.structured.data.verified).toBe(name === "vrm_set_favorite" ? null : true);
        expect(call.prompts).toHaveLength(1);
        expect(writesSent(call.server.fake).map((request) => `${request.method} ${request.path}`)).toEqual([
          testCase.write.join(" ")
        ]);
        expect(call.audits).toMatchObject([{ tool: name, outcome: "applied" }]);
      }
    );
  });
});
