import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { VrmError } from "../vrm/errors.js";
import {
  AccessTokensResponse,
  DataAttributeSearchResponse,
  GroupsOverviewResponse,
  InstallationUsersResponse,
  InvitesResponse
} from "../vrm/endpoints/fleet.js";
import { InstallationsResponse, UsersMeResponse } from "../vrm/endpoints/users.js";
import {
  AccessTokensDto,
  AttributeSearchDto,
  GroupsDto,
  InstallationUsersDto,
  InvitesDto,
  assertQueryAllowed,
  assertResultAllowed,
  locationWords,
  parseQuery,
  roleOf,
  sumOrNull,
  toAccessTokensDto,
  toAttributeSearchDto,
  toGroupsDto,
  toInstallationUsersDto,
  toInvitesDto
} from "./fleet.js";
import { toCapabilitiesDto, toInstallationListDto, toUserMeDto } from "./users.js";

const body = (name: string) => loadFixture("fleet", name).body;
const users = InstallationUsersResponse.parse(body("installation-users"));
const invites = InvitesResponse.parse(body("invites"));
const hidden = { exposePii: false } as const;
const exposed = { exposePii: true } as const;

/** An unmasked email: a local part of ordinary characters right before the @. */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

describe("toInstallationUsersDto", () => {
  it("masks names and emails by default", () => {
    const dto = toInstallationUsersDto(users, 151734, hidden);
    expect(InstallationUsersDto.parse(dto)).toEqual(dto);
    expect(dto).toEqual({
      idSite: 151734,
      timeZone: "UTC",
      people: [
        {
          kind: "user",
          id: 1234,
          name: "A***",
          email: "a***@example.com",
          accessLevel: "full_control",
          invitedAt: null
        },
        {
          kind: "invite",
          id: 42,
          name: "N*** U***",
          email: "n***@example.com",
          accessLevel: "monitoring",
          invitedAt: "2023-10-27T14:01:20+00:00"
        },
        { kind: "request", id: 5678, name: "P*** U***", email: "p***@example.com", accessLevel: null, invitedAt: null }
      ],
      groups: [
        { kind: "team", id: 10, name: "Operations Team", accessLevel: "monitoring", adminName: null },
        { kind: "site_group", id: 3, name: "Fleet A", accessLevel: null, adminName: "A***" }
      ]
    });
  });

  it("shows names and emails with VRM_EXPOSE_PII=1", () => {
    const dto = toInstallationUsersDto(users, 151734, exposed);
    expect(dto.people.map((person) => [person.name, person.email])).toEqual([
      ["Andrew", "andrew@example.com"],
      ["New User", "newuser@example.com"],
      ["Pending User", "pending@example.com"]
    ]);
    expect(dto.groups[1]?.adminName).toBe("Andrew");
  });

  it("returns empty lists and nulls for what VRM leaves out", () => {
    expect(
      toInstallationUsersDto(
        {
          success: true,
          users: [{ idUser: 1 }],
          invites: [{ idInvite: 2 }],
          userGroups: [{ idUserGroup: 3 }],
          siteGroups: [{ idSiteGroup: 4 }]
        },
        9,
        hidden
      )
    ).toEqual({
      idSite: 9,
      timeZone: "UTC",
      people: [
        { kind: "user", id: 1, name: null, email: null, accessLevel: null, invitedAt: null },
        { kind: "invite", id: 2, name: null, email: null, accessLevel: null, invitedAt: null }
      ],
      groups: [
        { kind: "team", id: 3, name: null, accessLevel: null, adminName: null },
        { kind: "site_group", id: 4, name: null, accessLevel: null, adminName: null }
      ]
    });
    expect(toInstallationUsersDto({ success: true }, 9, hidden)).toEqual({
      idSite: 9,
      timeZone: "UTC",
      people: [],
      groups: []
    });
  });
});

describe("toInvitesDto", () => {
  it("masks people, withholds messages and never has an invite key", () => {
    const dto = toInvitesDto(invites, 22, hidden);
    expect(InvitesDto.parse(dto)).toEqual(dto);
    const at = "2025-07-09T07:29:51+00:00";
    expect(dto).toEqual({
      idUser: 22,
      timeZone: "UTC",
      items: [
        {
          kind: "site_group_invite",
          id: 1234,
          name: "Installation Group 1",
          person: "J*** D***",
          idUser: null,
          message: null,
          at
        },
        { kind: "team_invite", id: 1234, name: "Team 1", person: "J*** D***", idUser: null, message: null, at },
        { kind: "team_join_request", id: 1234, name: "Team 1", person: "J*** D***", idUser: 5678, message: null, at },
        {
          kind: "site_access_request",
          id: 4321,
          name: "Main Site",
          person: "J*** D***",
          idUser: 5678,
          message: null,
          at
        }
      ],
      incomingTransfers: 0,
      transferOutcomes: 0
    });
    expect(JSON.stringify(dto)).not.toMatch(/inviteKey|abcdef123344|Welcome/);
  });

  it("shows names and messages with VRM_EXPOSE_PII=1, still without the invite key", () => {
    const dto = toInvitesDto(invites, 22, exposed);
    expect(dto.items.map((item) => [item.person, item.message])).toEqual([
      ["John Doe", "Welcome to Installation Group 1"],
      ["John Doe", "Welcome to Team 1"],
      ["Jane Doe", null],
      ["Jane Doe", null]
    ]);
    expect(JSON.stringify(dto)).not.toContain("abcdef123344");
  });

  it("maps the live demo reply and counts transfers without exposing them", () => {
    expect(toInvitesDto(InvitesResponse.parse(body("invites-demo")), 22, hidden)).toEqual({
      idUser: 22,
      timeZone: "UTC",
      items: [],
      incomingTransfers: 0,
      transferOutcomes: 0
    });
    const transfers = toInvitesDto(
      { success: true, data: { transfersIncoming: [{ idSite: 1, from: "x@y.z" }, {}], transferOutcomes: [{}] } },
      22,
      exposed
    );
    expect(transfers).toEqual({ idUser: 22, timeZone: "UTC", items: [], incomingTransfers: 2, transferOutcomes: 1 });
  });

  it("maps missing optional fields to null", () => {
    const dto = toInvitesDto(
      {
        success: true,
        data: {
          invitesSiteGroups: [{ idSiteGroup: 1 }],
          invitesUserGroups: [{ idUserGroup: 2 }],
          requestsUserGroups: [{ idUserGroup: 3 }],
          requestsInstallations: [{ idSite: 4 }]
        }
      },
      22,
      exposed
    );
    const empty = { name: null, person: null, idUser: null, message: null, at: null };
    expect(dto.items).toEqual([
      { kind: "site_group_invite", id: 1, ...empty },
      { kind: "team_invite", id: 2, ...empty },
      { kind: "team_join_request", id: 3, ...empty },
      { kind: "site_access_request", id: 4, ...empty }
    ]);
  });
});

describe("toGroupsDto", () => {
  it("maps the spec example into one list", () => {
    const dto = toGroupsDto(GroupsOverviewResponse.parse(body("groups-overview")), 22);
    expect(GroupsDto.parse(dto)).toEqual(dto);
    expect(dto).toEqual({
      idUser: 22,
      groups: [
        {
          kind: "team",
          id: 42,
          name: "Installers BV",
          role: "admin",
          siteIds: [101, 102],
          memberCount: 4,
          viaTeamIds: []
        },
        {
          kind: "installation_group",
          id: 123,
          name: "Boats NL",
          role: "member",
          siteIds: [205, 310],
          memberCount: 7,
          viaTeamIds: [42]
        }
      ]
    });
  });

  it("maps microgrids, owners and missing fields", () => {
    expect(
      toGroupsDto(
        {
          success: true,
          teams: [{ id: 1, isOwner: true, isAdmin: true }],
          installationGroups: [
            { id: 2, groupType: "microgrid", isOwner: true },
            { id: 3, teamUserCount: 2 }
          ]
        },
        22
      ).groups
    ).toEqual([
      { kind: "team", id: 1, name: null, role: "owner", siteIds: [], memberCount: null, viaTeamIds: [] },
      { kind: "microgrid", id: 2, name: null, role: "owner", siteIds: [], memberCount: null, viaTeamIds: [] },
      { kind: "installation_group", id: 3, name: null, role: "member", siteIds: [], memberCount: 2, viaTeamIds: [] }
    ]);
  });

  it.each([
    [{}, "member"],
    [{ isAdmin: true }, "admin"],
    [{ isOwner: true }, "owner"],
    [{ isOwner: false, isAdmin: false }, "member"],
    [{ isOwner: null, isAdmin: null }, "member"]
  ])("roleOf(%j) is %s", (flags, role) => {
    expect(roleOf(flags)).toBe(role);
  });

  it.each([
    [[], null],
    [[null, undefined], null],
    [[0], 0],
    [[2, null, 3], 5]
  ])("sumOrNull(%j) is %j", (counts, total) => {
    expect(sumOrNull(...counts)).toBe(total);
  });
});

describe("toAccessTokensDto", () => {
  const raw = AccessTokensResponse.parse(body("access-tokens"));

  it("maps ids and times and marks the token in use", () => {
    const dto = toAccessTokensDto(raw, 22, 1002);
    expect(AccessTokensDto.parse(dto)).toEqual(dto);
    expect(dto).toEqual({
      idUser: 22,
      timeZone: "UTC",
      tokens: [
        {
          id: 1001,
          name: "Home Assistant",
          scope: "all",
          createdAt: "2025-01-01T00:00:00+00:00",
          expiresAt: null,
          inUse: false
        },
        {
          id: 1002,
          name: "MCP server",
          scope: "all",
          createdAt: "2025-12-01T00:00:00+00:00",
          expiresAt: "2026-12-01T00:00:00+00:00",
          inUse: true
        }
      ]
    });
  });

  it("marks nothing in use for demo or Bearer logins", () => {
    expect(toAccessTokensDto(raw, 22, null).tokens.map((token) => token.inUse)).toEqual([false, false]);
    expect(toAccessTokensDto(raw, 22, undefined).tokens.map((token) => token.inUse)).toEqual([false, false]);
  });

  it("accepts numeric ids and nulls an unreadable id instead of guessing", () => {
    const dto = toAccessTokensDto(
      {
        success: true,
        tokens: [
          { idAccessToken: 5 },
          { idAccessToken: "abc" },
          { idAccessToken: "1e3" },
          { idAccessToken: 1.5 },
          { idAccessToken: " 7" },
          { idAccessToken: "7 " }
        ]
      },
      22,
      5
    );
    expect(dto.tokens.map((token) => [token.id, token.inUse])).toEqual([
      [5, true],
      [null, false],
      [null, false],
      [null, false],
      [null, false],
      [null, false]
    ]);
    expect(dto.tokens[0]).toMatchObject({ name: null, scope: null, createdAt: null, expiresAt: null });
  });

  it("never matches a null id to a null token in use", () => {
    expect(toAccessTokensDto({ success: true, tokens: [{ idAccessToken: "x" }] }, 1, null).tokens[0]?.inUse).toBe(
      false
    );
  });
});

describe("toAttributeSearchDto", () => {
  const raw = DataAttributeSearchResponse.parse(body("installation-data-attributes"));
  const request = { query: "bs", page: 1 };

  it("hides location values by default and lists the withheld codes", () => {
    const dto = toAttributeSearchDto(raw, request, { locationPrecision: "none" });
    expect(AttributeSearchDto.parse(dto)).toEqual(dto);
    expect(dto).toEqual({
      query: "bs",
      timeZone: "UTC",
      page: 1,
      count: 2,
      formats: { bs: "%.1F %%", lt: "%.5F LAT", lg: "%.5F LNG" },
      withheldCodes: ["lg", "lt"],
      sites: [
        { idSite: 151734, name: "35ft Yacht", lastSeenAt: "2026-12-07T17:25:52+00:00", values: { bs: 87.5 } },
        { idSite: 219742, name: "ESS System", lastSeenAt: "2026-12-07T17:25:00+00:00", values: { bs: "52.0" } }
      ]
    });
    expect(JSON.stringify(dto)).not.toMatch(/44\.71|-2\.109/);
  });

  it("treats city like none (VRM has no coarse position to offer)", () => {
    expect(toAttributeSearchDto(raw, request, { locationPrecision: "city" }).sites[0]?.values).toEqual({ bs: 87.5 });
  });

  it("shows location values with VRM_LOCATION_PRECISION=exact", () => {
    const dto = toAttributeSearchDto(raw, request, { locationPrecision: "exact" });
    expect(dto.withheldCodes).toEqual([]);
    expect(dto.sites[0]?.values).toEqual({ bs: 87.5, lt: 44.7155, lg: -2.10938 });
    expect(dto.sites[1]?.values).toEqual({ bs: "52.0", lt: null, lg: null });
  });

  it("hides a location value even when VRM sends no metadata for it", () => {
    const dto = toAttributeSearchDto(
      { success: true, records: [{ idSite: 1, value_LT: 1.5, value_x: 2 }], attributes: [] },
      request,
      { locationPrecision: "none" }
    );
    expect(dto.sites[0]?.values).toEqual({ x: 2 });
    expect(dto.withheldCodes).toEqual(["LT"]);
    expect(dto.formats).toEqual({});
  });

  it("hides attributes whose format says LAT/LNG/LON", () => {
    const dto = toAttributeSearchDto(
      {
        success: true,
        records: [{ idSite: 1, value_gx1: 1, value_gy1: 2, value_v: 3 }],
        attributes: [
          { idDataAttribute: 1, code: "gx1", formatWithUnit: "%.5F LON" },
          { idDataAttribute: 2, code: "gy1", formatWithUnit: "%.5F LAT" },
          { idDataAttribute: 3, code: "v" }
        ]
      },
      request,
      { locationPrecision: "none" }
    );
    expect(dto.sites[0]?.values).toEqual({ v: 3 });
    expect(dto.withheldCodes).toEqual(["gx1", "gy1"]);
    expect(dto.formats).toEqual({ gx1: "%.5F LON", gy1: "%.5F LAT", v: null });
  });

  it("keeps only scalar values and ignores keys that are not value_<code>", () => {
    const dto = toAttributeSearchDto(
      {
        success: true,
        records: [
          {
            idSite: 1,
            value_: 1,
            value_a: { nested: true },
            value_b: Number.NaN,
            value_c: true,
            value_d: null,
            other: 5
          }
        ],
        attributes: []
      },
      request,
      { locationPrecision: "none" }
    );
    expect(dto.sites[0]).toEqual({
      idSite: 1,
      name: null,
      lastSeenAt: null,
      values: { a: null, b: null, c: null, d: null }
    });
    expect(dto.count).toBe(1);
  });
});

describe("location classification (shared classifier, regression: WS1 F6)", () => {
  // The fleet search used its own lt/lg set and format regex, narrower than src/dto/location.ts:
  // lat, lon, longitude and altitude codes went through. It now uses locationAttributeKind.
  it.each(["lat", "longitude", "Lon", "altitude", "course"])("refuses a query on %s below exact", (code) => {
    expect(() => {
      assertQueryAllowed(`${code}>1`, { locationPrecision: "city" });
    }).toThrow(/location/);
  });

  it("withholds a value_ column whose code is a location code the old set did not know", () => {
    const dto = toAttributeSearchDto(
      { success: true, records: [{ idSite: 1, value_lat: 47.1, value_bs: 80 }], attributes: [] },
      { query: "bs>1", page: 1 },
      { locationPrecision: "none" }
    );
    expect(dto.sites[0]?.values).toEqual({ bs: 80 });
    expect(dto.withheldCodes).toEqual(["lat"]);
  });
});

describe("parseQuery (strict grammar)", () => {
  it.each([
    ["bs>=50,au=(1,2),IV1!", ["bs", "au", "IV1"]],
    ["foo AND bar>=1", ["foo", "bar"]],
    ['  x="bar" , y', ["x", "y"]],
    ["foo=(1 OR 3 OR 5)", ["foo"]],
    ["bs>=-1.5", ["bs"]],
    ["a!=1,b<2,c<=3,d>4,e=5", ["a", "b", "c", "d", "e"]],
    ["bs > 1", ["bs"]],
    ['n=("a b" OR 2)', ["n"]]
  ])("accepts %j as %j", (query, codes) => {
    expect(parseQuery(query)).toEqual(codes);
  });

  it.each([
    [""],
    ["bs OR lt>1"],
    ["(lt>1)"],
    ["bs>1;lt"],
    ['x="a,b"'],
    ['x="a\\"b"'],
    ["a,b,c,d,e,f"],
    ["bs>1,,"],
    ["a AND"],
    ["a and b"],
    ["bs=>1"],
    ["bs=(1 OR"],
    ["bs=1)"],
    ['x="a AND b"'],
    ["bs=1)(,y"],
    ["bs=(1))"],
    ['bs="x'],
    ["1bs>1"],
    ["_lt>1"],
    ["bs>abc"],
    ["bs=(1 AND 2)"],
    ["b s>1"],
    ["lt\u0000>1"]
  ])("refuses %j", (query) => {
    expect(parseQuery(query)).toBeUndefined();
  });
});

describe("locationWords", () => {
  it.each([
    ["bs>1", []],
    ['x="LT"', ["LT"]],
    ["bs>1 AND\tlt", ["lt"]],
    ["ltx=1,lt_1=2,alt=3", []],
    ["lg,lt,lg", ["lg", "lt"]]
  ])("%j -> %j", (query, words) => {
    expect(locationWords(query)).toEqual(words);
  });
});

describe("assertQueryAllowed", () => {
  const refusal = (query: string, locationPrecision: "none" | "city" | "exact" = "none") => {
    try {
      assertQueryAllowed(query, { locationPrecision });
    } catch (error) {
      return error as VrmError;
    }
    return undefined;
  };

  it("refuses location conditions unless precision is exact", () => {
    expect(refusal("bs>50,lt>44 AND lg<0")).toMatchObject({
      code: "bad_request",
      what: "The query filters on location",
      why: "lt, lg are location attributes; VRM_LOCATION_PRECISION is none",
      hint: "Remove the latitude/longitude conditions. The operator can allow them with VRM_LOCATION_PRECISION=exact."
    });
    expect(refusal("lt!", "city")?.why).toBe("lt is a location attribute; VRM_LOCATION_PRECISION is city");
    expect(refusal('x="lg"')?.why).toBe("lg is a location attribute; VRM_LOCATION_PRECISION is none");
    expect(refusal("lt>1", "exact")).toBeUndefined();
    expect(refusal("bs>1,ltx=2")).toBeUndefined();
  });

  it("refuses anything outside the grammar, even with exact precision", () => {
    for (const precision of ["none", "exact"] as const) {
      expect(refusal("bs OR lt>1", precision)).toMatchObject({
        code: "bad_request",
        what: "The query is not in the supported syntax",
        why: 'expected up to 5 conditions like bs>=50, bs!, au=(1,2) or x="text", joined by commas or AND',
        hint: 'Write conditions as code, code!, code<op>number, code="text" or code=(1 OR 2); op is one of = != > >= < <=.'
      });
    }
  });

  propTest.prop([fc.array(fc.constantFrom("bs", "v", "au", "IV1", "ss"), { minLength: 1, maxLength: 5 })])(
    "allows any well-formed query without location codes",
    (codes) => {
      expect(refusal(codes.map((c) => `${c}>1`).join(","))).toBeUndefined();
    }
  );

  /** Pieces of query text, including VRM syntax this server does not accept, and location codes in any case. */
  const piece = fc.oneof(
    fc.constantFrom("lt", "lg", "LT", "Lg", "bs", "au", "v1", "x"),
    fc.constantFrom(",", " AND ", " OR ", " and ", "(", ")", "!", "=", ">=", "<", "!=", '"', " ", "\t", ";", "|"),
    fc.integer({ min: -9, max: 99 }).map(String)
  );

  propTest.prop([fc.array(piece, { minLength: 1, maxLength: 12 })], { numRuns: 2000 })(
    "never lets a query with a location token through while VRM_LOCATION_PRECISION=none",
    (pieces) => {
      const query = pieces.join("");
      const tokens = query.split(/[^A-Za-z0-9_]+/);
      if (!tokens.some((token) => ["lt", "lg"].includes(token.toLowerCase()))) return;
      expect(refusal(query)?.code).toBe("bad_request");
    }
  );
});

describe("assertResultAllowed", () => {
  const attributes = [
    { idDataAttribute: 1, code: "bs", formatWithUnit: "%.1F %%" },
    { idDataAttribute: 2, code: "gy1", formatWithUnit: "%.5F LAT" },
    { idDataAttribute: 3, code: "gx1", formatWithUnit: null }
  ];

  it("refuses a result when VRM's metadata shows a queried code is a position", () => {
    expect(() => {
      assertResultAllowed("bs>1,GY1>40", attributes, { locationPrecision: "none" });
    }).toThrow("gy1 is a location attribute; VRM_LOCATION_PRECISION is none");
    expect(() => {
      assertResultAllowed("gy1>40", attributes, { locationPrecision: "exact" });
    }).not.toThrow();
  });

  it("allows results whose position attributes were not queried", () => {
    expect(() => {
      assertResultAllowed("bs>1,gx1!", attributes, { locationPrecision: "none" });
    }).not.toThrow();
    expect(() => {
      assertResultAllowed("not a query (", attributes, { locationPrecision: "none" });
    }).not.toThrow();
  });

  it("is applied by the DTO mapping", () => {
    expect(() =>
      toAttributeSearchDto(
        { success: true, records: [], attributes },
        { query: "gy1>40", page: 1 },
        { locationPrecision: "none" }
      )
    ).toThrow(VrmError);
  });
});

describe("privacy invariant: default DTOs never contain an unmasked email", () => {
  it("holds for every DTO built from every fixture that has emails", () => {
    const me = UsersMeResponse.parse(loadFixture("users", "me").body);
    const extended = InstallationsResponse.parse(loadFixture("users", "installations-extended").body).records;
    const outputs = [
      toUserMeDto(me, hidden),
      toInstallationListDto(extended, { idUser: 22, extended: true }),
      toCapabilitiesDto({ me, installations: extended, toolsets: [], toolCount: 0, headroom: 0, maxSites: 9 }),
      toInstallationUsersDto(users, 1, hidden),
      toInvitesDto(invites, 22, hidden)
    ];
    for (const output of outputs) expect(JSON.stringify(output)).not.toMatch(EMAIL);
    expect(JSON.stringify(toInstallationUsersDto(users, 1, exposed))).toMatch(EMAIL);
  });

  propTest.prop([fc.emailAddress(), fc.string()])("masks any email and name VRM sends", (email, name) => {
    const dto = toInstallationUsersDto(
      {
        success: true,
        users: [{ idUser: 1, name, email }],
        invites: [{ idInvite: 1, email }],
        pending: [{ idUser: 2, email }]
      },
      1,
      hidden
    );
    expect(JSON.stringify(dto)).not.toMatch(EMAIL);
    expect(JSON.stringify(dto)).not.toContain(JSON.stringify(email));
  });
});
