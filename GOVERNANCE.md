# Governance

This is an unofficial project, not affiliated with or endorsed by Victron Energy.

## Maintainer

The project has one maintainer, @gimi-q, who owns the repository, reviews issues, decides what is built and publishes releases. `.github/CODEOWNERS` reflects this.

## Decisions

- Architectural and policy decisions are recorded as ADRs in [docs/adr/](docs/adr/README.md). A decision changes only through a new ADR that supersedes the old one.
- Anyone can propose a change by opening an issue. The maintainer answers with a decision and, for larger changes, an ADR.
- Changes to the public contract (tool names, schemas, error codes, environment variables) follow [docs/VERSIONING.md](docs/VERSIONING.md).

## Contributions

Code contributions follow the clean-room policy in [CONTRIBUTING.md](CONTRIBUTING.md): ideas are re-implemented from an idea-level specification and credited in [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md); contributed code is not merged.

## Releases

Only the maintainer starts a release. Releases run from the `release` GitHub Actions workflow behind a protected environment, publish to npm with trusted publishing and provenance, attach the `.mcpb` bundle and an SBOM to the GitHub release, and update the official MCP Registry entry.

## Security

Vulnerabilities are handled as described in [SECURITY.md](SECURITY.md).

## Changes to this document

The maintainer may change this document. If the project gains more maintainers, this document will describe how they are added and how decisions are made between them.
