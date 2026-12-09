# Contributing

Thank you for your interest. Read this page before you open a pull request: this project has a clean-room policy that changes what happens to your code.

This is an unofficial project, not affiliated with or endorsed by Victron Energy.

## Clean-room policy

- Code from pull requests and forks is never merged, cherry-picked or copied into this repository.
- Ideas are welcome. When a pull request or issue contains a good idea, the maintainer writes an idea-level specification (what and why, no code). The feature is then implemented from that specification, the official VRM API documentation and this repository, by someone who has not used the contributed code.
- You are credited by name in [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md), and your pull request is closed with a thank-you and a link to the re-implementation.

Why: this server handles access tokens for real energy systems. Every line must have a known author, a clear license and pass the same gates. See [ADR-010](docs/adr/ADR-010-clean-room.md).

The most useful contributions are therefore issues: a bug report with steps to reproduce (ideally in demo mode), a description of a VRM endpoint or field that is missing, or a use case the tools do not answer well.

## Development setup

Requires Node.js 22 or newer.

```sh
npm ci
npm run build
node dist/bin.js --demo      # stdio server on the public VRM demo account
```

Live checks use the public demo account only (`--demo` or `VRM_DEMO=1`). Do not commit tokens, emails, names or locations of real users.

## Gates

A change is ready when all of these pass:

```sh
npm run typecheck        # tsc strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes
npm run lint             # eslint, prettier, dependency-cruiser, knip, markdownlint
npm run test:coverage    # 100% statements, branches, functions and lines
npx stryker run --mutate "<the files you changed>"   # mutation score of at least 90%
npm run inspect          # MCP Inspector --strict on tools/list, 0 warnings
```

Rules:

- Never lower a coverage threshold, mutation threshold or token budget. Write more tests.
- No coverage-ignore pragmas, and no `.skip`, `.only` or conditional tests (`test/hygiene.test.ts`).
- Tests assert behaviour and contracts, not mock echoes. Every bug fix ships a regression test.
- Every `.ts` file is plain ASCII.
- Docs and descriptions: plain, specific English; no em-dashes or en-dashes; no unverifiable claims.

Adding or changing a tool follows [docs/CONTRIBUTING-TOOLS.md](docs/CONTRIBUTING-TOOLS.md). Testing is described in [docs/TESTING.md](docs/TESTING.md).

## Commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat(stats): ...`, `fix(http): ...`, `docs: ...`), checked by commitlint (`npm run lint:commits`).

## Conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
