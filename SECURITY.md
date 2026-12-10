# Security policy

This is an unofficial, community project. It is not affiliated with or endorsed by Victron Energy. Report vulnerabilities in Victron products or in the VRM service itself to Victron, not here.

## Supported versions

| Version            | Supported                                               |
| ------------------ | ------------------------------------------------------- |
| 1.x                | Yes, latest minor release                               |
| 1.0.0 pre-releases | Until 1.0.0 is released                                 |
| 0.x                | No. Upgrade to 1.x (see `docs/MIGRATION-0.x-to-1.0.md`) |

## Reporting a vulnerability

Report privately through GitHub private vulnerability reporting:

<https://github.com/gimi-q/victron-vrm-mcp/security/advisories/new>

Do not open a public issue for a security problem. Include the version, how you run the server (stdio or HTTP, client name), the steps to reproduce, and the impact you expect. Never include a real VRM access token; use the demo account (`--demo`) to reproduce where you can.

What to expect:

- Acknowledgement within 7 days.
- A first assessment (accepted or not, severity) within 14 days.
- A fix or mitigation for high and critical issues within 30 days of acceptance where possible, then a GitHub security advisory and a release. You are credited unless you ask not to be.

## Scope

In scope: this repository, the npm package `@gimi-q/victron-vrm-mcp`, the `.mcpb` bundle and the container image built from this repository. Examples: token leakage into tool results or logs, bypass of `VRM_ALLOWED_SITES` or `VRM_WRITE_SITES`, a write sent without a person's approval, requests to hosts other than the pinned VRM hosts, HTTP transport bypasses (Host, Origin, path, authentication), prompt-injection paths that defeat the output sanitiser, personal data exposed by default.

Out of scope: the VRM API and portal (report to Victron Energy), MCP clients and AI models, and attacks that require an already compromised machine or a malicious operator configuration.

## Current controls

Details and the full analysis are in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

- Read-only by default: every tool is annotated read-only and the tool selection fails closed on anything else (`src/registry.ts`, `src/toolsets.ts`, ADR-004). The opt-in write tier needs `VRM_WRITE=1` and an explicit `VRM_WRITE_SITES` list; each write is shown to a person as a server-written summary and sent only after they approve it through MCP elicitation, once, without retry, within an hourly cap, then read back and audited (`src/write/`, ADR-012).
- Pinned hosts and a path allowlist: requests go only to `vrmapi.victronenergy.com` and `vrm-reports-api.victronenergy.com`, through routes in `src/vrm/routes.ts` with validated and encoded path parameters. Redirects to another origin are refused, so the token never leaves the VRM hosts (`src/vrm/http.ts`).
- Token handling: the token is read once from the environment (`src/config.ts`), never returned in a result, and redacted from logs (`src/log.ts`). Demo tokens stay inside `src/vrm/http.ts`.
- Site allowlist: `VRM_ALLOWED_SITES` is enforced on requests and responses and fails closed (`src/vrm/sites.ts`).
- Output sanitisation: invisible, BiDi and tag characters are removed from every string in a result (`src/sanitize.ts`), and results have a size budget (`VRM_MAX_OUTPUT_BYTES`, `src/registry.ts`).
- HTTP transport: exact `/mcp` path, Host and Origin checks, bearer authentication required on non-loopback addresses, constant-time comparison (`src/transports/http.ts`); body limits, a per-client rate limit, and the per-request credential mode only over TLS or loopback (`src/transports/http/`).
- Supply chain: three production dependencies, `npm audit --omit=dev` in CI, GitHub Actions pinned to commit SHAs, CodeQL, OpenSSF Scorecard, Dependabot, npm trusted publishing with provenance, a CycloneDX SBOM per release.

## Recommendations for users

- Create a dedicated VRM access token for this server (VRM portal > Preferences > Integrations > Access tokens), give it a name you recognise, and revoke it when you stop using the server. VRM tokens have no scopes: the token can do whatever your VRM user can.
- Use `VRM_ALLOWED_SITES` to limit the server to the installations you need.
- Leave writes off unless you need them. If you turn them on, list only the sites you want changed in `VRM_WRITE_SITES`, keep `VRM_WRITE_APPROVAL=elicitation`, and read each approval request before you tick it.
- Keep client configuration files that contain the token readable only by you (for example `chmod 600`).
- On HTTP, keep the default loopback address unless you need remote access, and then set a random `MCP_HTTP_AUTH_TOKEN` of at least 32 characters and use TLS in front.
