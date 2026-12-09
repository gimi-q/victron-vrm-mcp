import { fc, test as fcTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import {
  PER_REQUEST_CLIENT_ID,
  credentialAuthInfo,
  credentialFromContext,
  parseAuthorizationHeader,
  parseTokenHeader,
  tokenKindFor
} from "./credentials.js";

const ACCESS = "a".repeat(64);
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjIyfQ.c2lnbmF0dXJl";

describe("tokenKindFor", () => {
  it("treats JWT-shaped tokens as Bearer and everything else as Token", () => {
    expect(tokenKindFor(JWT)).toBe("Bearer");
    expect(tokenKindFor(ACCESS)).toBe("Token");
    expect(tokenKindFor("a.b")).toBe("Token");
    expect(tokenKindFor("a.b.")).toBe("Token");
    expect(tokenKindFor(".b.c")).toBe("Token");
    expect(tokenKindFor("a.b.c.d")).toBe("Token");
    expect(tokenKindFor("x a.b.c")).toBe("Token");
    expect(tokenKindFor("a.b.c x")).toBe("Token");
  });
});

describe("parseTokenHeader", () => {
  it("accepts a bare token of visible ASCII", () => {
    expect(parseTokenHeader(ACCESS)).toEqual({ token: ACCESS, kind: "Token" });
    expect(parseTokenHeader(JWT)).toEqual({ token: JWT, kind: "Bearer" });
    expect(parseTokenHeader("!".repeat(8))).toEqual({ token: "!".repeat(8), kind: "Token" });
    // The characters next to the excluded " (0x22) and \ (0x5c) stay allowed.
    expect(parseTokenHeader("#[]#[]#[]")?.token).toBe("#[]#[]#[]");
    expect(parseTokenHeader("~".repeat(512))?.token).toHaveLength(512);
  });

  it.each([
    undefined,
    "",
    "short",
    "a".repeat(7),
    "a".repeat(513),
    `Token ${ACCESS}`,
    ` ${ACCESS}`,
    `${ACCESS}\t`,
    `${ACCESS}\u00e9`,
    `${ACCESS}\u0000`,
    `${ACCESS}\u007f`,
    `${ACCESS}"`,
    `${ACCESS}\\`
  ])("refuses %j", (value) => {
    expect(parseTokenHeader(value)).toBeUndefined();
  });
});

describe("parseAuthorizationHeader", () => {
  it("reads Token and Bearer schemes case-insensitively", () => {
    expect(parseAuthorizationHeader(`Token ${ACCESS}`)).toEqual({ token: ACCESS, kind: "Token" });
    expect(parseAuthorizationHeader(`token ${ACCESS}`)).toEqual({ token: ACCESS, kind: "Token" });
    expect(parseAuthorizationHeader(`Bearer ${JWT}`)).toEqual({ token: JWT, kind: "Bearer" });
    expect(parseAuthorizationHeader(`BEARER ${JWT}`)).toEqual({ token: JWT, kind: "Bearer" });
  });

  it("sends an access token given as Bearer with the Token kind (what MCP clients with static headers do)", () => {
    expect(parseAuthorizationHeader(`Bearer ${ACCESS}`)).toEqual({ token: ACCESS, kind: "Token" });
  });

  it("keeps the explicit Token scheme even for a JWT-shaped value", () => {
    expect(parseAuthorizationHeader(`Token ${JWT}`)).toEqual({ token: JWT, kind: "Token" });
  });

  it.each([
    undefined,
    "",
    ACCESS,
    `Basic ${ACCESS}`,
    `Token  ${ACCESS}`,
    `Token ${ACCESS} extra`,
    `Bearer short`,
    `Bearer ${"a".repeat(513)}`,
    ` Token ${ACCESS}`,
    `Token ${ACCESS}\u00e9`,
    `XToken ${ACCESS}`,
    `Token ${ACCESS}"`,
    `Bearer a\\${ACCESS}`
  ])("refuses %j", (value) => {
    expect(parseAuthorizationHeader(value)).toBeUndefined();
  });

  fcTest.prop([fc.string({ maxLength: 600 })])("never throws and only returns well-formed tokens", (value) => {
    const parsed = parseAuthorizationHeader(value);
    if (parsed !== undefined) expect(parsed.token).toMatch(/^[\x21\x23-\x5b\x5d-\x7e]{8,512}$/);
  });
});

describe("authInfo round trip", () => {
  it("wraps a credential behind a fixed marker token and reads it back", () => {
    const credential = { token: ACCESS, kind: "Token" as const };
    const info = credentialAuthInfo(credential);
    expect(info).toEqual({
      token: PER_REQUEST_CLIENT_ID,
      clientId: PER_REQUEST_CLIENT_ID,
      scopes: [],
      extra: { vrmCredential: credential }
    });
    expect(info.token).not.toContain(ACCESS);
    expect(credentialFromContext({ authInfo: info })).toEqual(credential);
  });

  it("ignores contexts without, or with someone else's, authInfo", () => {
    expect(credentialFromContext(undefined)).toBeUndefined();
    expect(credentialFromContext({})).toBeUndefined();
    expect(credentialFromContext({ era: "modern" })).toBeUndefined();
    expect(
      credentialFromContext({
        authInfo: { token: "x", clientId: "other", scopes: [], extra: { vrmCredential: { token: ACCESS } } }
      })
    ).toBeUndefined();
  });
});
