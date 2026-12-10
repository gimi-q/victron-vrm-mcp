/**
 * Error taxonomy for every failure the VRM request core can produce.
 *
 * Each code carries a fixed default for `retryable` and a default hint, so a tool never has to
 * invent wording. The registry turns a VrmError into the MCP error contract (isError text plus a
 * structured `error` object). Runtime-agnostic: no Node imports.
 */

export const VRM_ERROR_CODES = [
  "auth",
  "forbidden",
  "not_found",
  "bad_request",
  "rate_limited",
  "upstream_unavailable",
  "timeout",
  "network",
  "invalid_response",
  "deprecated",
  "api_error",
  "site_not_allowed",
  "approval_required",
  "cancelled"
] as const;

export type VrmErrorCode = (typeof VRM_ERROR_CODES)[number];

interface CodeDefaults {
  readonly retryable: boolean;
  readonly what: string;
  readonly hint: string;
}

/** Default wording per code. `what` is the one-line summary; `hint` is the next action for the model or user. */
export const ERROR_DEFAULTS: Readonly<Record<VrmErrorCode, CodeDefaults>> = {
  auth: {
    retryable: false,
    what: "VRM rejected the access token (HTTP 401)",
    hint: "Set VRM_TOKEN to a valid VRM access token (VRM portal > Preferences > Integrations > Access tokens) and keep VRM_TOKEN_KIND=Token, or start the server with --demo."
  },
  forbidden: {
    retryable: false,
    what: "The token lacks rights on this site (HTTP 403)",
    hint: "The token is valid but this VRM user has no access to the requested site or feature. Ask the site owner for access, or list the sites this token can read."
  },
  not_found: {
    retryable: false,
    what: "VRM has no such resource (HTTP 404)",
    hint: "Check the id. Site ids (idSite) come from the installation list."
  },
  bad_request: {
    retryable: false,
    what: "VRM rejected the request parameters",
    hint: "Fix the parameter named in the message and call the tool again."
  },
  rate_limited: {
    retryable: true,
    what: "VRM rate limit reached (HTTP 429)",
    hint: "Wait retryAfterSeconds before retrying. VRM allows about 3 requests per second on average (burst 200)."
  },
  upstream_unavailable: {
    retryable: true,
    what: "VRM is unavailable",
    hint: "VRM returned a server error or a maintenance page. Retry in a minute."
  },
  timeout: {
    retryable: true,
    what: "VRM did not answer in time",
    hint: "Retry, or ask for a shorter time range. Raise VRM_TIMEOUT_MS if this keeps happening."
  },
  network: {
    retryable: true,
    what: "Could not reach VRM",
    hint: "Check the internet connection and any proxy settings, then retry."
  },
  invalid_response: {
    retryable: false,
    what: "VRM sent a response this server cannot read",
    hint: "This is likely an API change on the VRM side. Report the tool name and time in an issue."
  },
  deprecated: {
    retryable: false,
    what: "Victron has deprecated this VRM endpoint",
    hint: "Use the replacement named in the message."
  },
  api_error: {
    retryable: false,
    what: "VRM reported an error",
    hint: "Read the VRM message; it usually names the missing or invalid parameter."
  },
  site_not_allowed: {
    retryable: false,
    what: "This site is not in VRM_ALLOWED_SITES",
    hint: "The operator restricted this server to specific sites. Use one of the allowed site ids."
  },
  cancelled: {
    retryable: false,
    what: "The call was cancelled before anything was sent to VRM",
    hint: "Nothing was sent, so nothing changed. Call the tool again if the change is still wanted."
  },
  approval_required: {
    retryable: false,
    what: "This change needs a human approval that could not be obtained",
    hint: "Nothing was written. Use an MCP client that supports elicitation (form mode), or ask the operator; VRM_WRITE_APPROVAL=host relies on the client's own tool prompt instead."
  }
};

/**
 * What a VRM `error_code` may look like to be passed on. The value comes from the response body,
 * so anything else (free text, control or bidi characters, a long string) is dropped rather than
 * shown to the model (release review WS1 F4).
 */
export const VRM_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

export interface VrmErrorInit {
  /** Overrides the default one-line summary. */
  readonly what?: string;
  /** Why it failed, in VRM's own words when available (already free of secrets). */
  readonly why?: string;
  readonly httpStatus?: number;
  readonly retryable?: boolean;
  readonly retryAfterSeconds?: number;
  readonly hint?: string;
  /** VRM's own `error_code` field, when present. Dropped unless it matches VRM_ERROR_CODE. */
  readonly vrmErrorCode?: string;
  /** Route id (never a URL with query string or token). */
  readonly route?: string;
}

export class VrmError extends Error {
  override readonly name = "VrmError";
  readonly code: VrmErrorCode;
  readonly what: string;
  readonly why: string | undefined;
  readonly httpStatus: number | undefined;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | undefined;
  readonly hint: string;
  readonly vrmErrorCode: string | undefined;
  readonly route: string | undefined;

  constructor(code: VrmErrorCode, init: VrmErrorInit = {}) {
    const defaults = ERROR_DEFAULTS[code];
    const what = init.what ?? defaults.what;
    super(init.why === undefined ? what : `${what}: ${init.why}`);
    this.code = code;
    this.what = what;
    this.why = init.why;
    this.httpStatus = init.httpStatus;
    this.retryable = init.retryable ?? defaults.retryable;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.hint = init.hint ?? defaults.hint;
    this.vrmErrorCode =
      init.vrmErrorCode !== undefined && VRM_ERROR_CODE.test(init.vrmErrorCode) ? init.vrmErrorCode : undefined;
    this.route = init.route;
  }
}

export function isVrmError(value: unknown): value is VrmError {
  return value instanceof VrmError;
}
