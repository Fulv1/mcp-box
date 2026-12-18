# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Planned
- Homebrew tap formula (`brew install Fulv1/tap/mcp-box`).
- Raycast Store submission (`raycast/extensions`).

## [2.0.0] - 2026-12-17

### Changed
- **Standalone Repository & Unified TypeScript Engine (`Node.js >= 22`, zero runtime npm dependencies)**: extracted `mcp-box` into a dedicated MIT repository where the CLI and the native Raycast extension share 100% of `src/core/{engine,clients,toml}.ts`.
- **Parallel JSON-RPC Doctor**: `mcp-box doctor` now runs bounded-concurrency (`6`-worker) async `initialize` handshakes (~5x faster across 20+ servers).
- **Multi-Format Client Configurator**: native support for `mcpServers` JSON, VS Code `servers` JSON, and surgical comment-preserving `[mcp_servers.*]` TOML configs via customizable `settings.json`.
- **Decoupled Optional Keystore Support**: works 100% standalone out of the box, automatically enabling `kc exec` RAM secret injection and `Cmd+K` cross-extension navigation when `kc-keychain` is present.

[Unreleased]: ../../compare/v2.0.0...HEAD
[2.0.0]: ../../releases/tag/v2.0.0
