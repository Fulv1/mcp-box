# Architecture & Security Design

This document outlines the real-world failure modes that motivated `mcp-box`, its threat model, and the architectural choices behind its implementation.

## 1. Origin: Why `npx -y` and `~/Documents` Break Real Workstations

Almost every Model Context Protocol (MCP) server README instructs users to paste `"command": "npx", "args": ["-y", "@scope/some-mcp-server"]` (or `uvx some-server`) into their desktop client's JSON file, or to clone a repo under `~/Documents/GitHub/...` and point `node` at it.

In practice, once you run more than five local MCP servers on a corporate or hardened macOS laptop, three things fail silently at the worst possible moment:

1. **macOS TCC (`Errno 1: Operation not permitted`)**: GUI applications on macOS cannot read files or follow symlinks inside `~/Documents`, `~/Desktop`, or `~/Downloads` without explicit Full Disk / Folder entitlements. A server tested in iTerm2 works fine, then dies immediately with `Connection closed` inside a GUI MCP host.
2. **Cold registry downloads behind TLS-inspecting proxies**: running `npx -y` or `uvx` on every client launch triggers 10-25 parallel registry metadata checks. On corporate networks with TLS inspection or transient `ECONNRESET` resets, startup crosses the host's 10s-30s handshake deadline and drops half your tools.
3. **Supply-chain exposure (`@latest` on every boot)**: executing `npx -y pkg` pulls whatever version was published five minutes ago straight into an environment holding your API tokens.

`mcp-box` solves all three by treating MCP servers like system packages: **install once into `~/.local/share/mcp-servers`, expose deterministic wrappers in `~/.local/bin`, verify every binary with a parallel JSON-RPC `initialize` doctor, and update on your own schedule.**

## 2. Threat Model & Supply-Chain Posture

### Defenses enforced by `mcp-box`
- **Zero runtime npm dependencies**: `mcp-box` itself executes exclusively on Node.js 22+ built-in `node:*` modules.
- **No floating `@latest` execution at client startup**: MCP hosts invoke pinned local binaries in `~/.local/bin/<wrapper>`, never `npx -y` or `uvx`. Upgrades happen only when you explicitly run `mcp-box upgrade`.
- **Plaintext secret rejection**: `mcp-box add --env` refuses secret-shaped variable names (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*API_KEY*`, `*AUTH*`) so credentials are never written into client JSON/TOML files.
- **Optional OS Keystore integration (`kc-keychain`)**: `mcp-box` has **no hard dependency** on any external secret tool. If [`kc-keychain`](https://github.com/Fulv1/kc-keychain) (`kc`) is detected on the system, `mcp-box` automatically wraps secret-bearing servers in `kc exec VAR -- ~/.local/bin/<wrapper>` and verifies secret existence via a single non-decrypting `security -i` batch call.
- **Clean staging of local Git checkouts**: `staged` servers copy only explicitly listed build artifacts (`dist/`, `server.py`) into `~/.local/share/mcp-servers/<name>`, never copying `.git` or `.env` files.
- **Atomic `0600` config updates with backups**: every client JSON or TOML update writes a `0600` `.bak-mcpbox` backup and replaces the target atomically (`tmp` + `fsync` + `rename`), checking macOS `pgrep` process guards first when an app overwrites its config on quit.

## 3. Core Engineering Choices

### 3.1 Single Strict TypeScript Codebase Shared by CLI and Raycast
Both the `mcp-box` CLI and the native Raycast extension share 100% of the same strict TypeScript modules under `src/core/`:
- **`src/core/toml.ts`**: comment-preserving surgical parser and writer for `[mcp_servers.<name>]` and `[mcp_servers.<name>.env]` sections.
- **`src/core/clients.ts`**: multi-format client adapter supporting standard `mcpServers` JSON, VS Code `"servers"` JSON, and `[mcp_servers.*]` TOML, customizable via `~/.config/mcp-box/settings.json`.
- **`src/core/engine.ts`**: package installer (`npm --prefix` + `uv tool`), wrapper generator, bounded-concurrency (`6`-worker) JSON-RPC 2.0 `initialize` doctor, and drift scanner (`audit` / `adopt`).

During `npm run build`, `scripts/sync-raycast-core.mjs` mirrors `src/core/*.ts` into `raycast-extension/src/core/` so `raycast-extension/` builds completely standalone for the Raycast Store without external script dependencies.
