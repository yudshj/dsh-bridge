# DSH Bridge — Antigravity Plugin Bundle

Native Antigravity plugin bundle for [`@local/dsh-bridge`](../README.md), packaging:

- `plugin.json` — Plugin manifest (`dsh-bridge` / **DSH Bridge**) for Antigravity's Plugins Manager
- `mcp_config.json` — Local stdio MCP server configuration (`node /path/to/dsh-bridge/mcp/server.mjs --client antigravity`)
- `skills/dsh-bridge/SKILL.md` — On-demand procedural skill teaching Antigravity how to use the 9 `dsh_*` session-control and full-duplex MCP tools safely
- `assets/logo.svg` — High-contrast square SVG icon

## Install into Antigravity Plugins Manager

First edit `mcp_config.json` and replace `/path/to/dsh-bridge` with the absolute path of your clone.

Link this directory into `~/.gemini/config/plugins/dsh-bridge`:

```bash
mkdir -p ~/.gemini/config/plugins
ln -s /path/to/dsh-bridge/antigravity-plugin ~/.gemini/config/plugins/dsh-bridge
```

Once linked, **DSH Bridge** appears directly in Antigravity's **Plugins Manager** where you can toggle it on or off at any time. Remember to also enable **External Leader Bridge** and allowlist your target session(s) inside **DSH Settings → External Leader Bridge**.
