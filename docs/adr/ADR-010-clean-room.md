# ADR-010: Clean-room provenance and credits

- Status: Accepted, 2026-12-07

## Context

Two community pull requests and several forks proposed useful ideas for this project. Merging or copying contributor code brings risks: unclear licensing and provenance, code that does not meet the test and mutation gates, and the possibility of hidden malicious changes (supply chain, prompt-injection payloads in descriptions). This server handles credentials that control energy systems.

## Decision

- Contributor code from pull requests and forks is never merged, cherry-picked or copied.
- The maintainer reads a contribution, writes an idea-level specification (what and why, no code), and an implementer who has not seen the contributed code builds it from that specification, the official VRM API documentation and this repository.
- Each re-implemented idea is credited by name in `ACKNOWLEDGEMENTS.md`, and the original pull request is thanked and closed with a link to the re-implementation.
- `CONTRIBUTING.md` states this policy before anyone opens a pull request.

## Consequences

- Contributors get credit, not commit authorship. The policy says so up front.
- Every line in the repository has a known author and passed the same gates.
