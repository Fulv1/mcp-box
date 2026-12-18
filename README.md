<div align="center">

<img src="docs/assets/banner.svg" alt="mcp-box: Local MCP package manager, parallel health doctor, and multi-client configurator" width="100%">

<br>

<a href="CHANGELOG.md"><img src="docs/assets/badges/version.svg" alt="version 2.3.0"></a>
<a href="#quick-start"><img src="docs/assets/badges/status.svg" alt="status: stable"></a>
<a href="#tests"><img src="docs/assets/badges/tests.svg" alt="tests: 19/19 passing"></a>
<a href="LICENSE"><img src="docs/assets/badges/license.svg" alt="license: MIT"></a>

### Stop running `npx -y` on every boot and hitting macOS TCC `Operation not permitted` errors.

[Why I built this](#why-i-built-this) · [What you get](#what-you-get) · [Quick start](#quick-start) · [Raycast Extension](#raycast-extension) · [Optional Keychain Companion](#optional-keychain-companion) · [Roadmap](#roadmap) · [Architecture](ARCHITECTURE.md) · [Tests](#tests)

</div>

---

## Why I built this

After wiring more than twenty local Model Context Protocol (MCP) servers across desktop apps, editors, and Raycast, two things broke almost every week:

1. **Cold `npx -y` and `uvx` launches timed out**: spawning twenty `npx -y` processes simultaneously on app startup hammers `registry.npmjs.org` and PyPI, stalls behind corporate TLS proxies, and silently executes unvetted `@latest` releases on every launch.
2. **macOS TCC killed servers cloned in `~/Documents`**: any MCP server executed from `~/Documents/GitHub/...` worked fine in my terminal, then failed immediately with `Errno 1: Operation not permitted` when launched by a GUI desktop app.

**`mcp-box` installs every `npm`, Python `uv`, or staged Git MCP server once into `~/.local/share/mcp-servers`, exposes clean wrappers in `~/.local/bin`, verifies them in parallel with real JSON-RPC `initialize` handshakes, and synchronizes your MCP client configs in one command.**

## What you get

<table>
<tr>
<td width="33%" valign="top">

### Install Once, Start Fast
Consolidates all `npm` MCP servers into a single local prefix (`~/.local/share/mcp-servers/node`) and Python servers into `uv` tools, generating fast `~/.local/bin/*-mcp` wrappers outside TCC-protected folders.

</td>
<td width="33%" valign="top">

### Parallel Doctor & Drift Audit
`mcp-box doctor` runs concurrent JSON-RPC `initialize` handshakes against every wrapper in ~3 seconds and audits your client configs for leftover `npx`, `uvx`, or `~/Documents` entries (`mcp-box adopt` migrates them automatically).

</td>
<td width="33%" valign="top">

### Multi-Client & Raycast Native
Toggle any server across JSON (`mcpServers`), VS Code (`servers`), and TOML (`[mcp_servers.*]`) configs from the CLI or the standalone TypeScript Raycast extension. Zero runtime npm dependencies.

</td>
</tr>
</table>

## Quick start

### Requirements
- **Node.js 22+** (zero runtime npm dependencies)
- **`uv`** *(optional, only needed when managing Python MCP servers)*

```bash
git clone https://github.com/Fulv1/mcp-box.git
cd mcp-box
npm install && npm run build
./install.sh
```

*(On Windows PowerShell: `.\install.ps1`)*

### Core Workflow

```bash
# 1. Paste any README JSON/JSONC block directly from your clipboard (or add explicitly)
pbpaste | mcp-box paste
mcp-box add whois --npm @bharathvaj/whois-mcp
mcp-box add pandoc --uv mcp-pandoc --with "mcp<2"

# 2. Export all managed servers in one zero-secret bundle for Raycast 'Import MCP Servers'
mcp-box export-raycast

# 3. Monitor active MCP RAM footprint, spot multi-host duplicates, and free memory
mcp-box ps
mcp-box kill --duplicates

# 4. Inspect managed servers, secret status, and active client placements
mcp-box list

# 5. Pin SHA-256 tool schemas into tools.lock.json & verify against Rug-Pulls / Tool Poisoning
mcp-box lock
mcp-box doctor

# 6. Wrap any MCP server in a zero-Docker OS kernel sandbox (blocks ~/.ssh, ~/.aws, Keychains, + optional offline IP lock)
mcp-box sandbox enable markitdown-mcp --no-network
mcp-box sandbox enable whois-mcp

# 7. Automatically adopt legacy `npx -y` entries found in client configs
mcp-box audit && mcp-box adopt

# 8. Upgrade all managed npm & uv packages on your own schedule
mcp-box upgrade
```

### Customizing Client Config Paths (`~/.config/mcp-box/settings.json`)

Out of the box, `mcp-box` detects standard Cursor, VS Code, and Windsurf paths. You can define any set of JSON (`"json"` / `"vscode_json"`) or TOML (`"toml"`) MCP host configs in `~/.config/mcp-box/settings.json`:

```json
{
  "defaultTargets": ["cursor", "desktop", "cli_toml"],
  "clients": {
    "cursor": {
      "label": "Cursor",
      "filePath": "~/.cursor/mcp.json",
      "format": "json"
    },
    "desktop": {
      "label": "Desktop Host",
      "filePath": "~/Library/Application Support/MCPHost/mcp_config.json",
      "format": "json",
      "processGuardMac": "MCPHost"
    },
    "cli_toml": {
      "label": "TOML Host",
      "filePath": "~/.config/mcp-cli/config.toml",
      "format": "toml"
    }
  }
}
```

## Raycast Extension (`raycast-extension/`)

`raycast-extension/` embeds the exact same TypeScript engine as the CLI (no external Python or shell script prerequisites) and uses `LocalStorage` warm caching for instant `0 ms` rendering:

- **Manage Local MCP Servers**: filter by runtime (`npm`, `uv`, `staged`, or active), test live JSON-RPC handshakes (`Enter`), toggle MCP hosts (`Cmd+1..5`), export all servers in 1 click for Raycast `Import MCP Servers` (`Cmd+E`), and copy single server arguments (`Cmd+Shift+C`).
- **Import MCP from README JSON**: paste any `"mcpServers": { ... }` snippet from a GitHub README; `mcp-box` installs the `npx`/`uvx` package locally and promotes secret keys to Keychain references automatically.
- **Running MCP Processes & RAM**: inspect every live MCP process on your Mac, identify which host app spawned it, highlight multi-host duplicates, and terminate (`SIGTERM` / `SIGKILL`) runaway or duplicate instances.
- **Add Local MCP Server**: guided form to install and register a new `npm` or `uv` MCP server.
- **Doctor & Upgrade Local MCPs**: parallel health report and one-keystroke package upgrade (`Cmd+U`).

```bash
cd raycast-extension
npm install && npm run build
# Open Raycast -> "Import Extension" -> select raycast-extension/
```

## Optional Keychain Companion (`kc-keychain`)

`mcp-box` works completely standalone with no required companion tools.

When an MCP server requires an API token (`mcp-box add shodan --npm @burtthecoder/mcp-shodan --secret SHODAN_API_KEY`), `mcp-box` refuses to write plaintext secrets into client config files. If **[`kc-keychain`](https://github.com/Fulv1/kc-keychain)** (`kc`) is installed on your machine, `mcp-box` automatically:
1. wraps the server command with `kc exec SHODAN_API_KEY -- ~/.local/bin/shodan-mcp` (injecting the secret in RAM only);
2. checks secret presence in a single non-decrypting Keychain pass;
3. links `Cmd+K` in the Raycast extension directly to `kc-keychain` via Raycast's cross-extension `launchCommand` API.

## Roadmap

- [x] **Paste README JSON/JSONC Importer (`v2.1`)**: convert copied `npx` / `uvx` README snippets into local binaries and Keychain secret references in one step.
- [x] **1-Click Raycast Bundle Export (`v2.1`)**: generate a zero-secret `mcpServers` bundle ready for Raycast's native `Import MCP Servers` command.
- [x] **Live Process, Logical Target & Duplicate Monitor (`v2.1` / `v2.2`)**: resolve generic workers (`mcp-remote`, multi-tenant binaries) to their exact configured MCP server and host session, with split-pane duplicate breakdown and one-keystroke cleanup.
- [x] **Tool-Poisoning & Rug-Pull Lockfile (`v2.2`)**: scan `tools/list` metadata for hidden Unicode / covert prompt-injection directives and pin canonical SHA-256 schemas in `tools.lock.json` so `mcp-box doctor` catches post-upgrade tool mutations.
- [x] **Zero-Docker Native OS Sandboxing (`v2.3`)**: symlink-resolved macOS XNU Seatbelt (`sandbox-exec`) and Linux Bubblewrap (`bwrap`) profiles (`0 MB` extra RAM) blocking `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, and Keychains, plus optional `--no-network` IP socket lock for offline tools.
- [x] **Cross-Platform macOS & Windows 11 + Raycast Windows (`v2.3`)**: dual-platform Raycast manifest (`macOS` + `Windows`), `%APPDATA%` client discovery, and CIM/`taskkill` process management on Windows 11.
- [ ] **Virtual Profiles (`v2.4`)**: group servers into named profiles (`work`, `lab`, `minimal`) to switch active toolsets in one command.
- [ ] **Homebrew Tap & Raycast Store Publication**: `brew install Fulv1/tap/mcp-box` and official `raycast/extensions` release.

## Tests

```bash
npm test
```

Nineteen unit and integration tests cover surgical TOML round-trips, multi-line arrays, JSON / VS Code / TOML client syncing, README JSONC snippet parsing, Raycast bundle export, logical MCP target disambiguation, Day-1 tool-poisoning detection, cryptographic `tools.lock.json` Rug-Pull detection, live XNU Seatbelt `EPERM` credential-read & `--no-network` enforcement, drift auditing, and parallel JSON-RPC probing.

---

Crafted and maintained by [@Fulv1](https://github.com/Fulv1) · Released under the [MIT License](LICENSE).
