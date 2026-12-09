import { describe, expect, it, vi } from "vitest";
import { REDACTED, createLogger, redact, silentLogger } from "./log.js";

const NOW = new Date("2026-12-07T12:00:00.000Z");

function capture(level: "debug" | "info" | "warn" | "error" | "silent", secrets?: string[]) {
  const lines: string[] = [];
  const logger = createLogger({
    level,
    sink: (line) => lines.push(line),
    now: () => NOW,
    ...(secrets === undefined ? {} : { secrets })
  });
  return { logger, lines, parsed: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe("createLogger", () => {
  it("writes one JSON object per line with ts, level and msg", () => {
    const { logger, parsed } = capture("debug");
    logger.debug("d", { a: 1 });
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect(parsed()).toEqual([
      { ts: "2026-12-07T12:00:00.000Z", level: "debug", msg: "d", a: 1 },
      { ts: "2026-12-07T12:00:00.000Z", level: "info", msg: "i" },
      { ts: "2026-12-07T12:00:00.000Z", level: "warn", msg: "w" },
      { ts: "2026-12-07T12:00:00.000Z", level: "error", msg: "e" }
    ]);
  });

  it("respects the level threshold", () => {
    const { logger, parsed } = capture("warn");
    logger.debug("no");
    logger.info("no");
    logger.warn("yes");
    logger.error("yes");
    expect(parsed().map((line) => line.level)).toEqual(["warn", "error"]);
    const silent = capture("silent");
    silent.logger.error("nothing");
    expect(silent.lines).toEqual([]);
  });

  it("redacts registered secrets everywhere, including the message", () => {
    const { logger, lines } = capture("info", ["initial-secret-1"]);
    logger.addSecret("later-secret-2");
    logger.addSecret("later-secret-2");
    logger.addSecret("short");
    logger.info("token initial-secret-1 used", { detail: "x later-secret-2 y", nested: [{ v: "short" }] });
    expect(lines.join("")).not.toMatch(/initial-secret-1|later-secret-2/);
    expect(lines[0]).toContain("short");
    expect(lines[0]).toContain(REDACTED);
  });

  it("forgets a removed secret and ignores one it never had", () => {
    const { logger, lines } = capture("info", ["kept-secret-1", "dropped-secret-2"]);
    logger.removeSecret("never-registered");
    logger.removeSecret("dropped-secret-2");
    logger.info("kept-secret-1 dropped-secret-2");
    expect(lines[0]).toContain(`"msg":"${REDACTED} dropped-secret-2"`);
  });

  it("redacts secrets of exactly the minimum length (6)", () => {
    const { logger, lines } = capture("info");
    logger.addSecret("abcdef");
    logger.addSecret("abcde");
    logger.info("abcdef abcde");
    expect(lines[0]).toContain(`"msg":"${REDACTED} abcde"`);
  });

  it("defaults the sink to stderr via console.error and the clock to now", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    createLogger({ level: "info" }).info("hello");
    expect(spy).toHaveBeenCalledOnce();
    expect(JSON.parse(spy.mock.calls[0]![0] as string)).toMatchObject({ level: "info", msg: "hello" });
    spy.mockRestore();
  });

  it("silentLogger drops everything", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    silentLogger.error("x");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("redact", () => {
  it("hides secret-named keys whatever their value", () => {
    expect(
      redact({
        token: "a",
        Authorization: "b",
        password: 1,
        apiKey: "c",
        api_key: "c",
        cookie: "d",
        secretThing: {},
        safe: "ok"
      })
    ).toEqual({
      token: REDACTED,
      Authorization: REDACTED,
      password: REDACTED,
      apiKey: REDACTED,
      api_key: REDACTED,
      cookie: REDACTED,
      secretThing: REDACTED,
      safe: "ok"
    });
  });

  it("hides credentials pasted into free text", () => {
    expect(redact("header was Token abcdefgh12345 and Bearer eyJhbGciOi.xyz")).toBe(
      `header was Token ${REDACTED} and Bearer ${REDACTED}`
    );
    expect(redact("Token short")).toBe("Token short");
  });

  it("truncates at exactly depth 6, arrays included", () => {
    expect(redact([[[[[["deep"]]]]]])).toEqual([[[[[["deep"]]]]]]);
    expect(redact([[[[[[["deeper"]]]]]]])).toEqual([[[[[["[TRUNCATED]"]]]]]]);
  });

  it("handles errors, arrays, scalars and deep nesting", () => {
    expect(redact(new TypeError("bad Token abcdefgh123"))).toEqual({
      name: "TypeError",
      message: `bad Token ${REDACTED}`
    });
    expect(redact([1, null, true])).toEqual([1, null, true]);
    let deep: unknown = "leaf";
    for (let i = 0; i < 10; i++) deep = { d: deep };
    expect(JSON.stringify(redact(deep))).toContain("[TRUNCATED]");
  });
});
