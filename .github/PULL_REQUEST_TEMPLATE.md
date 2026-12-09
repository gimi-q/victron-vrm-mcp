<!--
Clean-room policy: code from pull requests is not merged, cherry-picked or copied into this repository.
If your change contains a good idea, the maintainer writes an idea-level specification, the idea is
re-implemented from it, and you are credited in ACKNOWLEDGEMENTS.md. See CONTRIBUTING.md and
docs/adr/ADR-010-clean-room.md. An issue describing the idea is usually the better route.
-->

## What and why

## Checklist

- [ ] I have read the clean-room policy in CONTRIBUTING.md and understand that this code will not be merged as is.
- [ ] `npm run typecheck` passes.
- [ ] `npm run lint` passes.
- [ ] `npm run test:coverage` passes at 100% statements, branches, functions and lines, with no coverage-ignore pragmas.
- [ ] Stryker on the changed files scores at least 90%.
- [ ] `npm run inspect` reports 0 warnings.
- [ ] Toolsnap changes (`test/__toolsnaps__/`) are intended and listed below (they change the public contract, see docs/VERSIONING.md).
- [ ] No tokens, emails, names or locations of real users in code, fixtures or this description.
- [ ] Commit messages follow Conventional Commits.

## Contract changes

<!-- Tool names, schemas, error codes or env vars that changed, or "none". -->
