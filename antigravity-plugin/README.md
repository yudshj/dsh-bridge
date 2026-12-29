# DSH Bridge — Antigravity Plugin Bundle

Native Antigravity plugin bundle for [`@local/dsh-bridge`](../README.md), packaging:

- `plugin.json` — Plugin manifest (`dsh-bridge` / **DSH Bridge**) for Antigravity's Plugins Manager
- [`mcp_config.json.sample`](mcp_config.json.sample) — Template for the local stdio MCP server configuration
- `skills/dsh-bridge/SKILL.md` — On-demand procedural skill teaching Antigravity how to use the 9 `dsh_*` session-control and full-duplex MCP tools safely
- `assets/logo.svg` — High-contrast square SVG icon

## Install into Antigravity Plugins Manager

Run the following commands from the repository root. Setup creates `antigravity-plugin/mcp_config.json` from the template with the absolute path to the MCP server. Existing settings stay intact.

To configure it manually, copy `mcp_config.json.sample` to `mcp_config.json` alongside it and replace `/path/to/dsh-bridge` in the copy. Git ignores this local file, and npm excludes it from packages.

```bash
npm run setup:antigravity
mkdir -p ~/.gemini/config/plugins
ln -s "$PWD/antigravity-plugin" ~/.gemini/config/plugins/dsh-bridge
```

Once linked, **DSH Bridge** appears directly in Antigravity's **Plugins Manager** where you can toggle it on or off at any time. Remember to also enable **External Leader Bridge** and allowlist your target session(s) inside **DSH Settings → External Leader Bridge**.
