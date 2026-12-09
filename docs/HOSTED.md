# HTTP transport and hosted Worker

The server speaks MCP over stdio by default. This page covers the two HTTP editions:

1. **Self-hosted HTTP** (`MCP_TRANSPORT=http`): the npm package as a Streamable HTTP server you run.
2. **Hosted header-auth Worker**: a stateless Cloudflare Worker where each caller sends their own VRM token in a header.

Both serve the same tools from the same code, statelessly (one server instance per request), to clients of both protocol eras: MCP 2026-07-28 and the 2025 `initialize` handshake.

## Self-hosted HTTP

```sh
MCP_TRANSPORT=http VRM_TOKEN=... npx @gimi-q/victron-vrm-mcp
# listening on http://127.0.0.1:3000/mcp
```

| Variable                         | Default     | Meaning                                                                                                                                                                                                                                                |
| -------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MCP_HTTP_HOST`                  | `127.0.0.1` | Address to bind. Anything other than a loopback address requires `MCP_HTTP_AUTH_TOKEN`.                                                                                                                                                                |
| `MCP_HTTP_PORT`                  | `3000`      | Port to bind.                                                                                                                                                                                                                                          |
| `MCP_HTTP_ALLOWED_HOSTS`         | empty       | Extra `Host` header values (exact `host` or `host:port`, case-insensitive) and Origin hosts to accept. A `Host` of a loopback name on the bound port or the bound address itself, and an `Origin` on a loopback name at any port, are always accepted. |
| `MCP_HTTP_AUTH_TOKEN`            | unset       | Shared secret clients send as `Authorization: Bearer <token>`. At least 32 characters, without whitespace, `"` or `\`. Compared in constant time. Never forwarded to VRM.                                                                              |
| `MCP_HTTP_CREDENTIAL_MODE`       | `operator`  | `operator`: every request uses the server's `VRM_TOKEN`. `per-request`: each request carries its own VRM token in `X-VRM-Token`.                                                                                                                       |
| `MCP_HTTP_BEHIND_TLS`            | `0`         | Set to `1` when a TLS-terminating proxy sits in front. Required for `per-request` on a non-loopback address or with a non-loopback `MCP_HTTP_ALLOWED_HOSTS` entry.                                                                                     |
| `MCP_HTTP_MAX_BODY_BYTES`        | `1048576`   | Largest request body (1 KiB to 4 MiB). Larger bodies get 413 before parsing.                                                                                                                                                                           |
| `MCP_HTTP_RATE_LIMIT`            | `300`       | Requests per minute per client address, with bursts up to the same number. Over the limit: 429 with `Retry-After`.                                                                                                                                     |
| `MCP_HTTP_DRAIN_TIMEOUT_MS`      | `10000`     | On shutdown, how long in-flight requests may finish before their connections are closed.                                                                                                                                                               |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `0`         | Accept `operator` mode without `MCP_HTTP_AUTH_TOKEN` although `MCP_HTTP_ALLOWED_HOSTS` names a non-loopback host. Logs a warning. See "Behind a reverse proxy".                                                                                        |

### Request checks

Every request is checked from its request line and headers before the body is read or a server instance is built. The first failing check answers:

1. The request target must be origin-form (`/path`): otherwise 400. A malformed target never crashes the server.
2. `GET`/`HEAD /healthz` (always 200) and `/readyz` (200, or 503 while draining) are answered here, without the Host check, so orchestrator probes work.
3. `Host` must be allowed: otherwise 403 (DNS rebinding protection).
4. `Origin`, when present, must be an `http(s)` origin on a loopback name or an allowed host. `null`, `file:`, extension and other schemes get 403.
5. The path must be exactly `/mcp`, compared on the raw target with no decoding or dot-segment removal. `/mcpx`, `/mcp/`, `/mcp/../x`, `//mcp`, `/MCP` and `/%6dcp` are 404.
6. The method must be `POST` (the stateless transport has no SSE stream or session to `GET` or `DELETE`): otherwise 405.
7. While draining: 503 with `Connection: close`.
8. A query parameter that looks like a credential (`token`, `key`, `auth`, `secret`, `pass`, `session`, `sig`) is refused with 400: tokens do not belong in URLs, which end up in logs.
9. Per-client rate limit: 429 with `Retry-After`.
10. `Content-Length` over the body limit: 413. Chunked bodies are bounded while streaming.
11. Authentication: the bearer token if configured (401), then in `per-request` mode the `X-VRM-Token` header (401) and, off loopback, `X-Forwarded-Proto: https` from your proxy (403).

The SDK then validates `Content-Type` (415), `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name`.

### Credential modes (ADR-009)

- **operator** (default): one VRM account, the server's `VRM_TOKEN` (or `--demo`). Protect the endpoint with `MCP_HTTP_AUTH_TOKEN` whenever it is reachable by anyone but you; the server enforces this for a non-loopback bind and for a non-loopback `MCP_HTTP_ALLOWED_HOSTS` entry.
- **per-request**: each caller sends `X-VRM-Token: <their VRM access token>`. The server builds a VRM client for that token only. Rate limiting and caching in the VRM core are keyed by a hash of the token, so callers never share budget or cached data. The token is registered as a secret on a per-request logger, so it never appears in logs. Allowed only on a loopback address with loopback-only `MCP_HTTP_ALLOWED_HOSTS`, or with `MCP_HTTP_BEHIND_TLS=1` behind a TLS proxy that sets `X-Forwarded-Proto: https` (and strips any value the client sent). Each request is judged by its `Host` too: on a loopback bind, a request with a non-loopback `Host` must arrive with `X-Forwarded-Proto: https`, else it gets 403. Cannot be combined with `VRM_DEMO`.

`MCP_HTTP_AUTH_TOKEN` and `X-VRM-Token` are independent: the first protects your server, the second is the VRM credential. The bearer token is never sent to VRM.

### Shutdown

On the first `SIGINT` or `SIGTERM` the server stops accepting connections, `/readyz` turns 503, new MCP requests on kept-alive sockets get 503, and in-flight requests get up to `MCP_HTTP_DRAIN_TIMEOUT_MS` to finish. Then every connection is closed and the process exits. A second signal exits at once.

### Logs

One JSON line per request on stderr: `method`, `route` (`mcp`, `healthz`, `readyz`, `other` or `invalid`), `status`, `durationMs`, `client` (remote address), and the `Mcp-Method` and `Mcp-Name` header values when they are well-formed. Headers, query strings, bodies and credentials are never logged.

### Behind a reverse proxy

- Terminate TLS at the proxy and forward to `127.0.0.1:3000`.
- Add your public hostname to `MCP_HTTP_ALLOWED_HOSTS`.
- Set `MCP_HTTP_AUTH_TOKEN` (32 or more random characters, for example `openssl rand -hex 32`) and give it to your MCP clients as `Authorization: Bearer <token>`. In `operator` mode the server refuses to start with a non-loopback `MCP_HTTP_ALLOWED_HOSTS` entry and no auth token: the loopback bind does not protect it once the proxy forwards public traffic, and every caller would get your VRM account. `MCP_HTTP_ALLOW_UNAUTHENTICATED=1` overrides the refusal and logs a warning; use it only when the proxy itself authenticates every caller.

```sh
MCP_TRANSPORT=http VRM_TOKEN=... \
MCP_HTTP_ALLOWED_HOSTS=mcp.example.com \
MCP_HTTP_AUTH_TOKEN="$(openssl rand -hex 32)" \
npx @gimi-q/victron-vrm-mcp
```

- Make the proxy pass the public `Host` header through (nginx: `proxy_set_header Host $host;`). A proxy that rewrites `Host` to `127.0.0.1` makes every request look local, which defeats both exposure checks: the refusal to serve the operator's token without `MCP_HTTP_AUTH_TOKEN`, and the HTTPS requirement for `X-VRM-Token`. If the proxy must rewrite `Host`, set `MCP_HTTP_AUTH_TOKEN` (and in `per-request` mode keep `MCP_HTTP_BEHIND_TLS=1`).
- The rate limit keys on the TCP peer address, which behind a proxy is the proxy itself. Either rate limit at the proxy, or raise `MCP_HTTP_RATE_LIMIT` accordingly.

## Hosted header-auth Worker

For MCP clients that can only add a remote URL with a static header (custom connectors in web chat clients, for example). The Worker:

- reads the caller's VRM token from `Authorization: Token <vrm>`, `Authorization: Bearer <vrm>` or `x-api-key: <vrm>` (exactly one of them), and forwards it to VRM as `X-Authorization`. A value shaped like a JWT (three dot-separated parts) is forwarded as `Bearer`; anything else, including an access token sent as `Bearer`, is forwarded as `Token`;
- never reads a token from the query string; credential-like query parameters are refused with 400;
- stores nothing: no KV, no Durable Objects, no database. Per-isolate memory holds rate-limit buckets and the VRM core's per-token cache, keyed by a hash of the token (TTL up to 30 min, stale copies kept up to 6 h to answer when VRM fails);
- refuses plain HTTP (403), pins `Host` to `MCP_PUBLIC_HOSTNAME` (optionally with `:443`) and `Origin` to `https://MCP_PUBLIC_HOSTNAME` plus `MCP_ALLOWED_ORIGINS`;
- rate limits per client by `CF-Connecting-IP` (`MCP_HTTP_RATE_LIMIT`, per isolate; add a Cloudflare rate-limiting rule for a global limit);
- runs the same request checks as the self-hosted server, minus the bearer token (the VRM token is the credential);
- refuses to start (503 on every request, reason in Workers Logs) if `VRM_TOKEN`, `VRM_DEMO`, `MCP_HTTP_AUTH_TOKEN` or `MCP_HTTP_CREDENTIAL_MODE` is set, or `MCP_PUBLIC_HOSTNAME` is missing.

Forwarding the caller's VRM token is deliberate and limited: it is the VRM API credential the caller chose to give this server, not an MCP OAuth access token, and it only ever goes to the pinned VRM hosts.

### Deploy (your Cloudflare account)

Deployment is not automated and needs your own Cloudflare account.

1. Edit `wrangler.toml`: set `MCP_PUBLIC_HOSTNAME` to the hostname the Worker will be served on, and optionally `MCP_ALLOWED_ORIGINS`, `VRM_TOOLSETS` and `MCP_HTTP_RATE_LIMIT`.
2. `npx wrangler login`, then `npx wrangler deploy`.
3. Check `https://<hostname>/healthz` returns `{"status":"ok"}`.
4. Optional: add a Cloudflare WAF rate-limiting rule on `/mcp`.

### Client configuration

URL: `https://<hostname>/mcp`. Header: `Authorization: Bearer <your VRM access token>` (or `Token`, or `x-api-key`). Create the access token in the VRM portal under Preferences, Integrations, Access tokens; a read-only user's token limits what the server can see.

## Not covered

- OAuth (RFC 9728 protected resource metadata, a consent page): designed for a later version and only built with Victron's authorization.
- OpenTelemetry export: not wired yet; the JSON access log is the observability surface.
