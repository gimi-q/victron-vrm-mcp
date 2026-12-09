# Pinned specifications

Exact copies of the official specifications this project is built and tested against. They are inputs, not documentation: never edit them.

| Directory      | Source                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| `vrm-api/`     | VRM API v2, `https://vrm-api-docs.victronenergy.com/docs/docs/openapi.yaml` and every file it references |
| `reports-api/` | VRM Reports API, `https://vrm-reports-api.victronenergy.com/docs/openapi-spec`                           |
| `schemas/`     | MCP Registry `server.json` schema, used by `test/packaging.test.ts`                                      |

[PINNED.json](PINNED.json) records the URL and SHA-256 of every file and the fetch date. `test/spec-pin.test.ts` checks the hashes, and the scheduled live smoke workflow downloads the files again and opens an issue when Victron changes them.

To re-pin: download the files again, update `PINNED.json`, run `npm run docs:generate` and review the diff of `docs/API-COVERAGE.md`.
