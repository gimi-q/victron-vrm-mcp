# Client setup

Unofficial project, not affiliated with or endorsed by Victron Energy.

Every local client starts the same command: `npx -y @gimi-q/victron-vrm-mcp`, with your VRM access token in `VRM_TOKEN`. Create the token in the VRM portal under Preferences > Integrations > Access tokens. To try a client without a token, replace the token with the `--demo` argument; the server then reads Victron's public demo account.

The package is scoped. The unscoped npm name `victron-vrm-mcp` belongs to a different project; always include `@gimi-q/`. The installed command is `vrm-mcp`.

Contents:

- [Local clients](#local-clients): Claude Desktop, Claude Code, VS Code, Cursor, Windsurf, Codex and the ChatGPT desktop app, Gemini CLI, Cline, Zed, Grok Build
- [Custom connectors in web chat clients](#custom-connectors-in-web-chat-clients): Claude, Grok, Mistral Le Chat, Perplexity
- [Troubleshooting](#troubleshooting): Windows, nvm, proxies

## Local clients

### Claude Desktop

Bundle: download `victron-vrm-mcp-<version>.mcpb` from the [releases page](https://github.com/gimi-q/victron-vrm-mcp/releases) and open it. Claude Desktop asks for the token (or demo mode), the toolsets and the allowed sites.

By hand: open Settings > Developer > Edit Config, which opens `claude_desktop_config.json` (`~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on Windows), and add:

```json
{
  "mcpServers": {
    "vrm": {
      "command": "npx",
      "args": ["-y", "@gimi-q/victron-vrm-mcp"],
      "env": { "VRM_TOKEN": "<your VRM access token>" }
    }
  }
}
```

Restart Claude Desktop after editing the file.

### Claude Code

```sh
claude mcp add vrm -e VRM_TOKEN=<your VRM access token> -- npx -y @gimi-q/victron-vrm-mcp
```

Add `--scope user` to make it available in every project. `/mcp` inside Claude Code shows whether it connected.

### VS Code

Create `.vscode/mcp.json` in your workspace. VS Code asks for the token the first time the server starts and keeps it out of the file:

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "vrm-token",
      "description": "VRM access token",
      "password": true
    }
  ],
  "servers": {
    "vrm": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@gimi-q/victron-vrm-mcp"],
      "env": { "VRM_TOKEN": "${input:vrm-token}" }
    }
  }
}
```

The tools are available to Copilot Chat in agent mode.

### Cursor

Add the server to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "vrm": {
      "command": "npx",
      "args": ["-y", "@gimi-q/victron-vrm-mcp"],
      "env": { "VRM_TOKEN": "<your VRM access token>" }
    }
  }
}
```

### Windsurf

In Cascade, open the MCP menu and choose **Open MCP config file**. Add the same `mcpServers` entry as for Cursor, save, and refresh the server list. The file's location has moved between releases; the menu always opens the right one ([Windsurf MCP docs](https://docs.windsurf.com/windsurf/cascade/mcp)).

### Codex and the ChatGPT desktop app

The Codex CLI, its IDE extension and the ChatGPT desktop app share `~/.codex/config.toml` ([OpenAI docs](https://developers.openai.com/codex/mcp)). Add the server with:

```sh
codex mcp add vrm --env VRM_TOKEN=<your VRM access token> -- npx -y @gimi-q/victron-vrm-mcp
```

or edit the file:

```toml
[mcp_servers.vrm]
command = "npx"
args = ["-y", "@gimi-q/victron-vrm-mcp"]
env = { VRM_TOKEN = "<your VRM access token>" }
```

ChatGPT on the web can only add remote servers that use OAuth or no authentication, so it cannot pass a VRM token to this server. There, use Victron's own connector.

### Gemini CLI

```sh
gemini extensions install https://github.com/gimi-q/victron-vrm-mcp
```

The install asks for the settings declared in `gemini-extension.json`: the token (kept in the system keychain), demo mode, toolsets and allowed sites. Change them later with `gemini extensions config victron-vrm-mcp`.

Without the extension, add an `mcpServers` entry to `~/.gemini/settings.json`. Gemini CLI does not pass variables whose names contain `TOKEN` to servers unless the entry names them. Name it explicitly:

```json
{
  "mcpServers": {
    "vrm": {
      "command": "npx",
      "args": ["-y", "@gimi-q/victron-vrm-mcp"],
      "env": { "VRM_TOKEN": "$VRM_TOKEN" }
    }
  }
}
```

### Cline

Ask Cline to install the server from `https://github.com/gimi-q/victron-vrm-mcp`. It reads [llms-install.md](../llms-install.md), asks you for the token and writes `cline_mcp_settings.json`. To do it by hand, open the MCP settings file from Cline's MCP Servers view and add the same `mcpServers` entry as for Cursor.

### Zed

In Zed's `settings.json` ([Zed MCP docs](https://zed.dev/docs/ai/mcp)):

```json
{
  "context_servers": {
    "vrm": {
      "command": "npx",
      "args": ["-y", "@gimi-q/victron-vrm-mcp"],
      "env": { "VRM_TOKEN": "<your VRM access token>" }
    }
  }
}
```

### Grok Build

```sh
grok mcp add vrm -- npx -y @gimi-q/victron-vrm-mcp
```

Set `VRM_TOKEN` in the environment Grok Build starts from. Grok Build also reads `.cursor/mcp.json` and project `.mcp.json` files; a server set up for Cursor or Claude Code appears there too ([Grok Build MCP docs](https://docs.grok.com/build/features/mcp-servers)).

### Any other client

If the client reads an `mcpServers` JSON file, use the Cursor entry. Otherwise give it the command `npx`, the arguments `-y @gimi-q/victron-vrm-mcp` and the environment variable `VRM_TOKEN`. For clients that only add remote servers, see the next section.

## Custom connectors in web chat clients

Web chat clients cannot start a local process; they need an HTTPS URL. This project includes a stateless Cloudflare Worker for that: each person sends their own VRM token in a request header, and the Worker stores nothing.

**Self-host; not a public service.** There is no shared hosted instance of this server. Deploy the Worker to your own Cloudflare account first ([deploy steps](HOSTED.md#deploy-your-cloudflare-account)), then use your Worker's URL, `https://<your-hostname>/mcp`, below.

The Worker accepts the token in any one of these headers: `Authorization: Bearer <token>`, `Authorization: Token <token>` or `x-api-key: <token>`. It never reads a token from the URL; do not put one there.

These clients list connectors that the client vendor or Victron have approved. Adding this server yourself as a custom connector is a different thing: it is your own connection, and nothing here is listed in or endorsed by those directories.

### Claude (claude.ai, Claude Desktop and mobile)

1. Settings > Connectors > Add custom connector.
2. Name it (for example "My VRM") and enter `https://<your-hostname>/mcp`.
3. Add a request header named `Authorization` with the value `Bearer <your VRM access token>`, or `x-api-key` with the token alone. Claude accepts these standard header names on custom connectors.
4. Save, then enable the connector in a chat.

### Grok (grok.com)

1. Open Connectors, choose **New Connector**, then **Custom**.
2. Enter `https://<your-hostname>/mcp` and complete the authentication step with your VRM access token as the API key or bearer token.

On Business and Enterprise plans a team admin adds the connector in the cloud console under **Other**. Source: xAI's [connector docs](https://docs.x.ai/grok/connectors.md), which say API keys are entered in Grok; the exact header Grok sends has not been confirmed, and the Worker accepts only the three listed above.

### Mistral Le Chat

1. Open Connectors and add a custom MCP connector.
2. Enter `https://<your-hostname>/mcp`.
3. Choose **HTTP Bearer Token** as the authentication and paste your VRM access token. Le Chat sends it as `Authorization: Bearer <token>`, which the Worker accepts.

Source: Mistral's [MCP connector docs](https://docs.mistral.ai/le-chat/knowledge-integrations/connectors/mcp-connectors/).

### Perplexity

Perplexity's custom remote connectors accept OAuth, an API key or no authentication. Add a custom connector with `https://<your-hostname>/mcp` and choose API key, with your VRM access token as the key.

This guide is based on secondary sources that quote Perplexity's changelog; the exact header Perplexity sends for an API key has not been confirmed. If the connection fails with 401, the header is not one of the three the Worker accepts.

## Troubleshooting

### `npx` not found, or the server exits at once

Desktop clients start servers without your shell profile. A `node` installed with nvm, fnm, asdf or Volta is then often missing from their `PATH`.

- Check the Node version the client will use: the server needs Node.js 22 or newer.
- Use absolute paths. Run `which npx` (macOS, Linux) or `where npx` (Windows) in a terminal where it works, and put that full path in `command`.
- With nvm, the path contains the Node version, for example `~/.nvm/versions/node/v24.13.0/bin/npx`. After `nvm install` of a new version, update the path or keep the old version installed.
- Or install the package once and run the binary directly: `npm install -g @gimi-q/victron-vrm-mcp`, then use the absolute path of `vrm-mcp` as `command` with no arguments.

### Windows

- Most clients cannot start `npx` directly on Windows, because it is a `.cmd` script. Use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "@gimi-q/victron-vrm-mcp"]`.
- In JSON, write paths with doubled backslashes (`C:\\Program Files\\nodejs\\npx.cmd`) or forward slashes.
- `npm run docs:generate` in this repository uses POSIX environment syntax; on Windows run it from Git Bash or WSL. The server itself does not depend on this.

### Behind a proxy

The server uses Node's built-in `fetch`, which ignores `HTTPS_PROXY` unless Node is told to read it. On Node 24.5 or newer, or 22.21 or newer, set `NODE_USE_ENV_PROXY=1` next to the proxy variables:

```json
"env": {
  "VRM_TOKEN": "<your VRM access token>",
  "HTTPS_PROXY": "http://proxy.example:3128",
  "NO_PROXY": "localhost,127.0.0.1",
  "NODE_USE_ENV_PROXY": "1"
}
```

If your proxy inspects TLS with its own certificate authority, also set `NODE_EXTRA_CA_CERTS` to the path of that CA certificate.

### Check the setup outside the client

```sh
VRM_TOKEN=<your VRM access token> npx -y @gimi-q/victron-vrm-mcp doctor
```

`doctor` prints the account, the sites the token can read, the rights on one of them, the rate-limit headroom and the effective configuration with secrets redacted. If `doctor` works and the client does not, the problem is in the client's configuration: usually the command path, the Node version or a missing `env` entry. Client logs: Claude Desktop writes them to `~/Library/Logs/Claude/` on macOS and `%APPDATA%\Claude\logs\` on Windows; the server's own log lines are JSON on stderr.
