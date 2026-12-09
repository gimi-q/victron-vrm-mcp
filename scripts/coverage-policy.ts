/**
 * Operations that are deliberately not exposed (or are waiting for a check before they can be),
 * with the reason shown in docs/API-COVERAGE.md. Writes need no entry: every non-GET operation
 * that src/vrm/routes.ts does not declare as read-safe is excluded by the read-only rule. Add an
 * entry here only to give a write a more specific reason, or to exclude a read.
 *
 * Keys are "<api> <METHOD> <path>" exactly as in the pinned spec; an entry that matches no
 * operation fails the generator, so the list cannot rot when the spec is re-pinned.
 */
import type { Policy } from "./lib/matrix.js";

export const COVERAGE_POLICY: Policy = {
  "vrm GET /installations/{idSite}/data-download": {
    status: "excluded",
    reason: "Deprecated by Victron on 2026-02-25 in favour of the Reports API GET /download."
  },
  "vrm POST /installation-overview-download": {
    status: "not-yet",
    reason: "Candidate read-only download; added to the route allowlist only once verified to have no side effects."
  },
  "vrm POST /users/{idUser}/accesstokens": {
    status: "excluded",
    reason: "Creates an access token. Credentials never pass through the model (ADR-004, ADR-009)."
  },
  "vrm DELETE /users/{idUser}/accesstokens/{idAccessToken}": {
    status: "excluded",
    reason: "Revokes an access token (ADR-004)."
  },
  "vrm POST /users/{idUser}/logout-everywhere": {
    status: "excluded",
    reason: "Ends the user's other VRM sessions, a side effect (ADR-004)."
  },
  "reports GET /health": {
    status: "excluded",
    reason: "Service health probe of the Reports API; returns no installation data."
  }
};
