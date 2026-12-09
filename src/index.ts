/**
 * Public library API. Most users run the `vrm-mcp` binary; embedders (for example a hosted HTTP
 * edition) build servers from these pieces.
 */
export { ConfigError, parseConfig, redactConfig } from "./config.js";
export type { Config, Env, ParsedConfig } from "./config.js";
export { createLogger } from "./log.js";
export type { LogLevel, Logger } from "./log.js";
export { READ_ONLY_ANNOTATIONS, defineTool, registerVrmTool } from "./registry.js";
export type { ToolContext, ToolHost, VrmToolDef } from "./registry.js";
export { INSTRUCTIONS, createServerFactory } from "./server.js";
export type { ServerDeps } from "./server.js";
export { DEFAULT_TOOLSETS, TOOLSETS, TOOLSET_NAMES } from "./toolsets.js";
export type { ToolsetName } from "./toolsets.js";
export { startHttp } from "./transports/http.js";
export { startStdio } from "./transports/stdio.js";
export { MCP_NAME, PACKAGE_NAME, VERSION } from "./version.js";
export { VrmError } from "./vrm/errors.js";
export type { VrmErrorCode } from "./vrm/errors.js";
export { PINNED_BASE_URLS, VrmHttp, createVrmRuntime } from "./vrm/http.js";
export type { VrmClient, VrmResponse } from "./vrm/http.js";
