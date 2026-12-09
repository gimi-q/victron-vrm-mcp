# ADR-011: OAuth "Pattern B" for directory listings

- Status: Proposed, blocked on written authorization from Victron Energy
- Date: 2026-12-07

## Context

Listing a remote connector in the assistant directories of OpenAI, Anthropic and Google requires OAuth, and each has a rule that the publisher must own or be authorized for the API it connects to (r4 research, fetched 2026-12-07):

- OpenAI app submission guidelines, section 3.5(b): "We cannot approve plugins that primarily function as unofficial connectors to third-party services, including pass-through intermediary software layers." Section 4.2(b) also forbids collecting "Access credentials and authentication secrets (such as API keys...)".
- Anthropic Software Directory Policy, section 3.F: "Developers must verify that they own or control any API endpoint, domain, or user interface their Software connects to". Section 2.C forbids confusion or conflict with other directory software; Victron's own connector is already listed.
- Google Connected Apps policy forbids wrapping or repackaging third-party APIs the developer does not own.
- Microsoft MCP certification requires owning the endpoint.

VRM itself offers no OAuth for third parties and its access tokens have no scopes (r2).

"Pattern B" is our own OAuth 2.1 authorization server (for example `@cloudflare/workers-oauth-provider` on Cloudflare Workers, DCR or CIMD client registration, S256 PKCE, protected-resource metadata) whose consent page asks for the user's VRM access token and stores it encrypted in the grant properties, so only the holder of our access token can unwrap it.

## Decision (proposed)

- Design Pattern B, but do not build or deploy it until Victron Energy gives written authorization for a directory listing.
- Until then, the hosted option is header authentication ("Pattern A", ADR-009): users add the server as a custom connector with an `Authorization` or `x-api-key` header. Open registries without an ownership rule (official MCP Registry, Glama, Gemini CLI gallery, Cline, Smithery) are the listing targets.

## Consequences

- No submission to the OpenAI, Anthropic, Google or Microsoft directories without that authorization.
- If authorization arrives, this ADR is revised with the custody model, threat model additions (we would hold user tokens) and the OpenAI credential-collection conflict.
- Policy-safe alternative to evaluate separately: a Claude plugin of skills that uses Victron's official connector, which Anthropic policy 3.F explicitly allows.
