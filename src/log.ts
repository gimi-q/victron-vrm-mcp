/**
 * Structured JSON logging with redaction. One JSON object per line, written to a sink that the
 * entry point wires to stderr (stdout belongs to the stdio MCP transport).
 *
 * Runtime-agnostic: the default sink is console.error, which exists on Node and on Workers.
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** Registers a secret value so it is replaced by [REDACTED] wherever it appears in later lines. */
  addSecret(secret: string): void;
  /** Forgets a secret registered earlier, e.g. a demo session token that a newer login replaced. */
  removeSecret(secret: string): void;
  /**
   * Replaces every registered secret in `text` with [REDACTED]. Exact matches only: unlike log
   * lines, tool output keeps text that merely looks like a credential. The registry runs every
   * tool result through this, so a token that VRM or a proxy echoes never reaches the model.
   */
  redactSecrets(text: string): string;
}

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly sink?: (line: string) => void;
  readonly now?: () => Date;
  readonly secrets?: readonly string[];
}

export const REDACTED = "[REDACTED]";

/** Keys whose values are always secret, whatever they contain. */
const SECRET_KEY = /token|authorization|password|secret|cookie|api[-_]?key/i;
/** `Token abc...` / `Bearer abc...` credentials that slipped into a free-text field. */
const CREDENTIAL_IN_TEXT = /\b(Token|Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g;
/** Secrets shorter than this are not substring-redacted (too many false positives, too little entropy). */
const MIN_SECRET_LENGTH = 6;
const MAX_DEPTH = 6;

/** Replaces each secret, as an exact substring, with REDACTED. */
export function replaceSecrets(value: string, secrets: readonly string[]): string {
  let out = value;
  for (const secret of secrets) {
    if (secret !== "") out = out.split(secret).join(REDACTED);
  }
  return out;
}

function redactString(value: string, secrets: readonly string[]): string {
  return replaceSecrets(value.replace(CREDENTIAL_IN_TEXT, `$1 ${REDACTED}`), secrets);
}

/** Returns a deep copy of `value` with secrets removed. Exported for tests and for the config dump. */
export function redact(value: unknown, secrets: readonly string[] = [], depth = 0): unknown {
  if (typeof value === "string") return redactString(value, secrets);
  if (value instanceof Error) return { name: value.name, message: redactString(value.message, secrets) };
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.map((item: unknown) => redact(item, secrets, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? REDACTED : redact(item, secrets, depth + 1);
  }
  return out;
}

export function createLogger(options: LoggerOptions): Logger {
  const sink =
    options.sink ??
    ((line: string) => {
      console.error(line);
    });
  const now = options.now ?? (() => new Date());
  const secrets: string[] = [];
  const threshold = LEVEL_RANK[options.level];

  const addSecret = (secret: string): void => {
    if (secret.length >= MIN_SECRET_LENGTH && !secrets.includes(secret)) secrets.push(secret);
  };
  for (const secret of options.secrets ?? []) addSecret(secret);

  const write = (level: Exclude<LogLevel, "silent">, msg: string, fields?: LogFields): void => {
    if (LEVEL_RANK[level] < threshold) return;
    const body = redact({ ...fields }, secrets) as Record<string, unknown>;
    sink(JSON.stringify({ ts: now().toISOString(), level, msg: redactString(msg, secrets), ...body }));
  };

  return {
    debug: (msg, fields) => {
      write("debug", msg, fields);
    },
    info: (msg, fields) => {
      write("info", msg, fields);
    },
    warn: (msg, fields) => {
      write("warn", msg, fields);
    },
    error: (msg, fields) => {
      write("error", msg, fields);
    },
    addSecret,
    removeSecret: (secret) => {
      const index = secrets.indexOf(secret);
      if (index !== -1) secrets.splice(index, 1);
    },
    redactSecrets: (text) => replaceSecrets(text, secrets)
  };
}

/** A logger that drops everything; the default for library use and most tests. */
export const silentLogger: Logger = createLogger({ level: "silent" });
