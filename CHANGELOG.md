# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Planned
- Homebrew tap formula (`brew install Fulv1/tap/mcp-box`).
- Raycast Store submission (`raycast/extensions`).

## [2.1.0] - 2026-12-18

### Added
- **Paste README JSON/JSONC Importer (`mcp-box paste` + Raycast `Import MCP from README JSON`)**: accepts fenced or bare `mcpServers` / `servers` blocks copied from GitHub READMEs, installs `npx`/`uvx` packages locally outside `~/Documents`, and automatically promotes secret `env` keys to Keychain references.
- **1-Click Raycast Bundle Export (`mcp-box export-raycast` + `Cmd+E` in Raycast)**: generates `~/.config/mcp-box/raycast-mcp-servers.json` (`0600`, zero plaintext secrets) for Raycast's native `Import MCP Servers` command.
- **Live MCP Process, RAM & Duplicate Monitor (`mcp-box ps` / `mcp-box kill` + Raycast `Running MCP Processes & RAM`)**: identifies parent host apps, flags duplicate MCP servers running across multiple hosts, calculates reclaimable RAM, and terminates individual or duplicate instances without ever exposing command-line arguments.

## [2.0.0] - 2026-12-17

### Changed
- **Standalone Repository & Unified TypeScript Engine (`Node.js >= 22`, zero runtime npm dependencies)**: extracted `mcp-box` into a dedicated MIT repository where the CLI and the native Raycast extension share 100% of `src/core/{engine,clients,toml}.ts`.
- **Parallel JSON-RPC Doctor**: `mcp-box doctor` now runs bounded-concurrency (`6`-worker) async `initialize` handshakes (~5x faster across 20+ servers).
- **Multi-Format Client Configurator**: native support for `mcpServers` JSON, VS Code `servers` JSON, and surgical comment-preserving `[mcp_servers.*]` TOML configs via customizable `settings.json`.
- **Decoupled Optional Keystore Support**: works 100% standalone out of the box, automatically enabling `kc exec` RAM secret injection and `Cmd+K` cross-extension navigation when `kc-keychain` is present.

[Unreleased]: ../../compare/v2.0.0...HEAD
[2.0.0]: ../../releases/tag/v2.0.0
