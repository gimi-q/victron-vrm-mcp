/**
 * Every domain, in a fixed order. Domain agents edit only their own src/tools/<domain>.ts; this
 * list does not change when tools are added. The final tools/list order is set by the registry
 * (toolset, then name), not by this list.
 */
import { register as alarms } from "./alarms.js";
import { register as composites } from "./composites.js";
import { register as dess } from "./dess.js";
import { register as diagnostics } from "./diagnostics.js";
import { register as fleet } from "./fleet.js";
import { register as installations } from "./installations.js";
import { register as location } from "./location.js";
import { register as reports } from "./reports.js";
import { register as stats } from "./stats.js";
import { register as users } from "./users.js";
import { register as widgets } from "./widgets.js";
import { register as write } from "./write.js";
import type { ToolHost } from "../registry.js";

export const DOMAINS = {
  users,
  installations,
  stats,
  alarms,
  diagnostics,
  dess,
  reports,
  widgets,
  location,
  fleet,
  composites,
  write
} as const satisfies Record<string, (host: ToolHost) => void>;

export function registerAllDomains(host: ToolHost): void {
  for (const register of Object.values(DOMAINS)) register(host);
}
