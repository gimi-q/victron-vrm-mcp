/**
 * Write domain (ADR-012): the definitions and their logic live in src/write; the gate there is the
 * only code that can send a write. They are always queued, so docs and `vrm-mcp tools --all` list them,
 * but tools/list only shows them when VRM_WRITE=1 and VRM_WRITE_SITES turn read-only mode off.
 */
import { clearAlarmTool, createAlarmRuleTool, deleteAlarmRuleTool, updateAlarmRuleTool } from "../write/alarms.js";
import { updateDessSettingsTool } from "../write/dess.js";
import { registerWriteTool } from "../write/gate.js";
import {
  addTagTool,
  removeTagTool,
  resetForecastsTool,
  setFavoriteTool,
  updateSiteSettingsTool
} from "../write/site.js";
import type { ToolHost } from "../registry.js";

export function register(host: ToolHost): void {
  registerWriteTool(host, clearAlarmTool);
  registerWriteTool(host, createAlarmRuleTool);
  registerWriteTool(host, updateAlarmRuleTool);
  registerWriteTool(host, deleteAlarmRuleTool);
  registerWriteTool(host, addTagTool);
  registerWriteTool(host, removeTagTool);
  registerWriteTool(host, setFavoriteTool);
  registerWriteTool(host, resetForecastsTool);
  registerWriteTool(host, updateSiteSettingsTool);
  registerWriteTool(host, updateDessSettingsTool);
}
