/**
 * Write tools for one site's own settings (ADR-012): user tags, the favourite mark, forecast
 * resets and the general settings. Shapes follow the pinned spec (TagsCommand.yaml,
 * FavoriteCommand.yaml, ResetForecastsCommand.yaml, SettingsCommand.yaml); the readings where the
 * spec is ambiguous are listed in docs/KNOWN-LIMITATIONS.md.
 */
import * as z from "zod";
import { SiteIdInput } from "../dto/vrm-fields.js";
import { sanitizeText } from "../sanitize.js";
import { RESET_TYPES, getLastForecastReset } from "../vrm/endpoints/dess.js";
import { getTags } from "../vrm/endpoints/installations.js";
import { resolveIdUser } from "../vrm/endpoints/users.js";
import { APPROVAL_NOTE, showWritten } from "./gate.js";
import type { VrmClient } from "../vrm/http.js";
import type { Scalar, WriteToolDef } from "./gate.js";

/** Text the model sends to VRM must already be clean: no invisible, control or reordering characters. */
export const cleanText = (value: string): boolean =>
  !/[\t\n\r]/.test(value) && sanitizeText(value, { maxLength: Number.MAX_SAFE_INTEGER }) === value;

// ---------------------------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------------------------

const TagInput = z.strictObject({
  idSite: SiteIdInput,
  tag: z
    .string()
    .min(1)
    .max(64)
    .refine(
      (value) => value.trim() === value && cleanText(value),
      "no leading or trailing spaces, no control characters"
    )
    .describe("User tag, 1 to 64 chars")
});

const readUserTags = async (args: { readonly idSite: number }, vrm: VrmClient, signal: AbortSignal | undefined) =>
  (await getTags(vrm, { idSite: args.idSite }, signal)).data.tags.user ?? [];

const TAG_SHARED = {
  idempotent: true,
  risk: "normal",
  input: TagInput,
  readTool: "vrm_get_installation_tags",
  fields: { tagged: { label: "Has the tag" } },
  read: readUserTags,
  observe: (args: { readonly tag: string }, tags: readonly string[]) => ({ tagged: tags.includes(args.tag) })
} as const;

export const addTagTool: WriteToolDef<typeof TagInput, readonly string[]> = {
  ...TAG_SHARED,
  name: "vrm_add_installation_tag",
  title: "Add a tag to a site",
  description: `Add a user tag to a site (up to 64 chars), as the VRM portal's tag field does. ${APPROVAL_NOTE}`,
  destructive: false,
  plan: (args) => ({
    action: `add the user tag ${showWritten(args.tag)}`,
    desired: { tagged: true },
    request: { route: "write.tagAdd", body: { tag: args.tag, source: "user" } }
  })
};

export const removeTagTool: WriteToolDef<typeof TagInput, readonly string[]> = {
  ...TAG_SHARED,
  name: "vrm_remove_installation_tag",
  title: "Remove a tag from a site",
  description: `Remove a user tag from a site (up to 64 chars); team, group and automatic tags are not touched. ${APPROVAL_NOTE}`,
  destructive: true,
  plan: (args) => ({
    action: `remove the user tag ${showWritten(args.tag)}`,
    desired: { tagged: false },
    request: { route: "write.tagRemove", body: { tag: args.tag, source: "user" } }
  })
};

// ---------------------------------------------------------------------------------------------
// Favourite
// ---------------------------------------------------------------------------------------------

const FavoriteInput = z.strictObject({
  idSite: SiteIdInput,
  favorite: z.boolean().describe("true marks, false unmarks")
});

export const setFavoriteTool: WriteToolDef<typeof FavoriteInput, null> = {
  name: "vrm_set_favorite",
  title: "Mark a site as favourite",
  description: `Set or clear the favourite mark of a site for this VRM user. VRM has no read for the mark, so the result is never verified. ${APPROVAL_NOTE}`,
  destructive: false,
  idempotent: true,
  risk: "normal",
  input: FavoriteInput,
  readTool: "vrm_list_installations",
  fields: { favorite: { label: "Favourite" } },
  read: () => Promise.resolve(null),
  observe: () => ({ favorite: null }),
  plan: (args) => ({
    action: args.favorite ? "mark it as a favourite" : "remove its favourite mark",
    desired: { favorite: args.favorite },
    request: { route: "write.favorite", body: { favorite: args.favorite ? 1 : 0 } }
  }),
  verify: () => null
};

// ---------------------------------------------------------------------------------------------
// Forecast reset
// ---------------------------------------------------------------------------------------------

const ResetInput = z.strictObject({
  idSite: SiteIdInput,
  resetType: z.enum(RESET_TYPES).describe("Which forecast")
});

const isoOrNull = (unixSeconds: number): string | null =>
  unixSeconds > 0 ? new Date(unixSeconds * 1000).toISOString() : null;

export const resetForecastsTool: WriteToolDef<typeof ResetInput, number> = {
  name: "vrm_reset_forecasts",
  title: "Reset a site's forecasts",
  description: `Reset the solar or consumption forecast of a site: VRM ignores the history before now and forecasts as for a new site (less accurate for days to weeks). Not undoable. ${APPROVAL_NOTE}`,
  destructive: true,
  idempotent: false,
  risk: "normal",
  input: ResetInput,
  readTool: "vrm_get_reset_forecasts",
  fields: { lastReset: { label: "Last reset (UTC)" } },
  read: (args, vrm, signal) => getLastForecastReset(vrm, args.idSite, args.resetType, signal),
  observe: (_args, lastReset) => ({ lastReset: isoOrNull(lastReset) }),
  plan: (args) => ({
    action: `reset its ${args.resetType} forecast`,
    desired: { lastReset: "now" },
    request: { route: "write.resetForecasts", body: { resetType: args.resetType } },
    effects: [
      `VRM ignores all ${args.resetType} history before now; forecasts start over as for a new site and are less accurate until new data builds up.`
    ]
  }),
  verify: (before, after) =>
    typeof after.lastReset === "string" && (before.lastReset === null || after.lastReset > String(before.lastReset))
};

// ---------------------------------------------------------------------------------------------
// General settings
// ---------------------------------------------------------------------------------------------

const SettingsInput = z.strictObject({
  idSite: SiteIdInput,
  name: z
    .string()
    .min(1)
    .max(100)
    .refine(
      (value) => value.trim() === value && cleanText(value),
      "no leading or trailing spaces, no control characters"
    )
    .optional()
    .describe("Site name, 1 to 100 chars"),
  notes: z
    .string()
    .max(2000)
    .refine((value) => cleanText(value.replace(/\r?\n|\t/g, " ")), "no control characters except newline and tab")
    .optional()
    .describe("Site notes, up to 2000 chars; empty clears"),
  noDataAlarmTimeout: z.int().min(300).max(2_592_000).optional().describe("No-data alarm after, s (300 to 2592000)"),
  realtimeUpdates: z.boolean().optional().describe("Realtime updates on or off")
});

/** The installation fields this tool reads back (spec: InstallationsCommand.yaml). */
const SettingsRecord = z.object({
  idSite: z.int().positive(),
  name: z.string(),
  notes: z.string().nullish(),
  noDataAlarmTimeout: z.number().nullish(),
  realtimeUpdates: z.union([z.boolean(), z.number()]).nullish()
});
const SettingsResponse = z.object({ success: z.literal(true), records: z.array(SettingsRecord) });
type SettingsRecord = z.infer<typeof SettingsRecord>;

/** Tool parameter -> field of POST /installations/{idSite}/settings. */
export const SETTINGS_BODY_KEYS = {
  name: "description",
  notes: "notes",
  noDataAlarmTimeout: "noDataAlarmTimeout",
  realtimeUpdates: "realtimeUpdates"
} as const;
type SettingName = keyof typeof SETTINGS_BODY_KEYS;
const SETTING_NAMES = Object.keys(SETTINGS_BODY_KEYS) as SettingName[];

async function readSettings(
  args: { readonly idSite: number },
  vrm: VrmClient,
  signal: AbortSignal | undefined
): Promise<SettingsRecord | undefined> {
  const idUser = await resolveIdUser(vrm, undefined, signal);
  const { data } = await vrm.getJson(
    { route: "users.installations", params: { idUser }, query: { idSite: args.idSite }, signal },
    SettingsResponse
  );
  return data.records.find((record) => record.idSite === args.idSite);
}

export const updateSiteSettingsTool: WriteToolDef<typeof SettingsInput, SettingsRecord | undefined> = {
  name: "vrm_update_site_settings",
  title: "Update a site's settings",
  description: `Update a site's name, notes, no-data alarm delay (s, 300 to 2592000) or realtime updates; fields left out keep their value. Needs rights to change the site's settings. ${APPROVAL_NOTE}`,
  destructive: true,
  idempotent: true,
  risk: "normal",
  input: SettingsInput,
  readTool: "vrm_list_installations",
  fields: {
    name: { label: "Name" },
    notes: { label: "Notes" },
    noDataAlarmTimeout: { label: "No-data alarm after", unit: "s" },
    realtimeUpdates: { label: "Realtime updates" }
  },
  read: readSettings,
  observe: (_args, record) => ({
    name: record?.name ?? null,
    notes: record?.notes ?? null,
    noDataAlarmTimeout: record?.noDataAlarmTimeout ?? null,
    realtimeUpdates:
      record?.realtimeUpdates === undefined || record.realtimeUpdates === null ? null : Boolean(record.realtimeUpdates)
  }),
  plan: (args, _record, current) => {
    const desired: Record<string, Scalar> = {};
    for (const name of SETTING_NAMES) if (args[name] !== undefined) desired[name] = args[name];
    const body = Object.fromEntries(
      Object.entries(desired)
        .filter(([name, value]) => (current[name] ?? null) !== value)
        .map(([name, value]) => [SETTINGS_BODY_KEYS[name as SettingName], value])
    );
    return { action: "update its settings", desired, request: { route: "write.settings", body } };
  }
};
