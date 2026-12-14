# Installing the VRM MCP server (for AI agents such as Cline)

Unofficial MCP server for the Victron VRM API. Not affiliated with or endorsed by Victron Energy. It is read-only by default; opt-in writes (`VRM_WRITE`) ask a human to approve each change.

## Requirements

- Node.js 22 or newer (`node --version`).
- A VRM access token, created by the user in the VRM portal: Preferences > Integrations > Access tokens. Ask the user for it; never invent one. Without a token, use demo mode (below).

## Configuration

Add this server to the MCP settings file (for Cline: `cline_mcp_settings.json`):

```json
{
  "mcpServers": {
    "vrm": {
      "command": "npx",
      "args": ["-y", "@gimi-q/victron-vrm-mcp"],
      "env": {
        "VRM_TOKEN": "<the user's VRM access token>"
      }
    }
  }
}
```

The package is scoped: always use `@gimi-q/victron-vrm-mcp`. The installed binary is called `vrm-mcp`.

## Try it without a token (demo mode)

Use the public VRM demo account instead of a token:

```json
{
  "mcpServers": {
    "vrm": {
      "command": "npx",
      "args": ["-y", "@gimi-q/victron-vrm-mcp", "--demo"]
    }
  }
}
```

## Check the installation

```sh
npx -y @gimi-q/victron-vrm-mcp --version
npx -y @gimi-q/victron-vrm-mcp tools
VRM_TOKEN=<token> npx -y @gimi-q/victron-vrm-mcp doctor
```

`doctor` checks the token, the account's rights and the rate-limit headroom; `doctor --demo` does the same against the demo account without a token. After the server is connected, call `vrm_get_user_me` to confirm it works.

## Optional settings

| Variable            | Default           | Meaning                                                 |
| ------------------- | ----------------- | ------------------------------------------------------- |
| `VRM_TOOLSETS`      | `core,composites` | Toolsets to expose; `all` adds every non-opt-in toolset |
| `VRM_ALLOWED_SITES` | unset             | Comma-separated site ids the server may read            |
| `VRM_DEMO`          | `0`               | `1` uses the public VRM demo account (same as `--demo`) |

The full list is in `docs/CONFIGURATION.md`. The server only reads; it never changes anything in VRM.

## Windows

If `npx` is not found when the client starts the server, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "@gimi-q/victron-vrm-mcp"]`.

More client setups, nvm and proxy notes: `docs/CLIENTS.md`.
