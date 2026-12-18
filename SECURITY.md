# Security Policy

Never commit live credentials, API keys, private keys, or personal paths to this repository.

## Supported Versions

| Version | Supported |
|---|---|
| `2.0.x` | Yes |
| `< 2.0` | No |

## Security Model

- `mcp-box` eliminates floating `npx -y` / `uvx` execution at client startup by installing packages once into a local user prefix (`~/.local/share/mcp-servers`) and generating deterministic wrapper binaries.
- `mcp-box add --env` rejects secret-like variable names (`TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, `AUTH`) so credentials are never written in plain text to MCP host configuration files.
- See [ARCHITECTURE.md](ARCHITECTURE.md) for the complete supply-chain and local execution model.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

- Use [GitHub Private Vulnerability Reporting](../../security/advisories/new) on this repository, or contact **Fulv1** (`@Fulv1`) privately on GitHub.
- Include a minimal reproduction with synthetic data only.
