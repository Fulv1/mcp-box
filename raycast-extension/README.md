# MCP Box

Install local Model Context Protocol (MCP) servers once outside TCC-restricted folders, verify parallel JSON-RPC handshakes, and synchronize client configuration files.

## Features

- **Standalone TypeScript Engine**: requires only Node.js (and `uv` for Python MCP servers); no external wrapper scripts needed.
- **No Cold `npx` or `uvx` Timeouts**: installs npm packages into a single shared prefix (`~/.local/share/mcp-servers/node`) and generates fast standalone executables in `~/.local/bin`.
- **Parallel Handshake Doctor**: probes every installed MCP server concurrently with real JSON-RPC `initialize` requests.
- **Multi-Host Sync**: toggles MCP servers across JSON (`mcpServers` / `servers`) and TOML (`[mcp_servers.*]`) host configurations.
- **Optional `kc-keychain` Integration**: works standalone out of the box, and automatically wraps secret-bearing servers in `kc exec` when `kc-keychain` is present.
