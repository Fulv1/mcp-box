/**
 * Surgical, zero-dependency, comment-preserving TOML `[mcp_servers.<name>]`
 * parser and writer. Preserves all unrelated sections, comments, and formatting.
 */

export interface TomlMcpEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  enabled?: boolean;
  startup_timeout_sec?: number;
}

const HEADER_RE = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;

function splitHeaderPath(raw: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let inQuotes = false;
  let quoteChar = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === "\\" && i + 1 < raw.length) {
        cur += raw[++i]!;
      } else if (ch === quoteChar) {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      inQuotes = true;
      quoteChar = ch;
    } else if (ch === ".") {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim() || raw.endsWith(".")) parts.push(cur.trim());
  return parts;
}

function parseTomlScalarOrArray(raw: string): unknown {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const q = s[0];
    const inner = s.slice(1, -1);
    return q === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner;
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items: unknown[] = [];
    let cur = "";
    let inQ = false;
    let qCh = "";
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (inQ) {
        cur += ch;
        if (ch === "\\" && i + 1 < inner.length) cur += inner[++i]!;
        else if (ch === qCh) inQ = false;
      } else if (ch === '"' || ch === "'") {
        inQ = true;
        qCh = ch;
        cur += ch;
      } else if (ch === ",") {
        if (cur.trim()) items.push(parseTomlScalarOrArray(cur));
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) items.push(parseTomlScalarOrArray(cur));
    return items;
  }
  return s;
}

function stripInlineComment(line: string): string {
  let inQ = false;
  let qCh = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQ) {
      if (ch === "\\" && i + 1 < line.length) i++;
      else if (ch === qCh) inQ = false;
    } else if (ch === '"' || ch === "'") {
      inQ = true;
      qCh = ch;
    } else if (ch === "#") {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

export function parseTomlMcpServers(tomlText: string): Record<string, TomlMcpEntry> {
  const servers: Record<string, TomlMcpEntry> = {};
  const lines = tomlText.split(/\r?\n/);
  let currentSrv: string | null = null;
  let inEnvSubtable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const hm = line.match(HEADER_RE);
    if (hm?.[1]) {
      const parts = splitHeaderPath(hm[1]);
      if (parts[0] === "mcp_servers" && parts.length >= 2 && parts[1]) {
        currentSrv = parts[1];
        inEnvSubtable = parts[2] === "env";
        servers[currentSrv] = servers[currentSrv] || {};
        if (inEnvSubtable) {
          servers[currentSrv]!.env = servers[currentSrv]!.env || {};
        }
      } else {
        currentSrv = null;
        inEnvSubtable = false;
      }
      continue;
    }
    if (!currentSrv) continue;
    const clean = stripInlineComment(line);
    if (!clean || !clean.includes("=")) continue;
    const eqIdx = clean.indexOf("=");
    const key = clean.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
    let rhs = clean.slice(eqIdx + 1).trim();

    // Handle multi-line array values
    if (rhs.startsWith("[") && !rhs.endsWith("]")) {
      while (i + 1 < lines.length) {
        i++;
        const nextClean = stripInlineComment(lines[i]!);
        rhs += " " + nextClean;
        if (nextClean.endsWith("]")) break;
      }
    }

    const val = parseTomlScalarOrArray(rhs);
    const target = servers[currentSrv]!;
    if (inEnvSubtable) {
      target.env = target.env || {};
      target.env[key] = String(val);
    } else if (key === "command" && typeof val === "string") {
      target.command = val;
    } else if (key === "args" && Array.isArray(val)) {
      target.args = val.map(String);
    } else if (key === "url" && typeof val === "string") {
      target.url = val;
    } else if (key === "enabled" && typeof val === "boolean") {
      target.enabled = val;
    } else if (key === "startup_timeout_sec" && typeof val === "number") {
      target.startup_timeout_sec = val;
    }
  }
  return servers;
}

function formatTomlKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}

export function removeTomlMcpServer(tomlText: string, serverName: string): string {
  const lines = tomlText.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const hm = line.match(HEADER_RE);
    if (hm?.[1]) {
      const parts = splitHeaderPath(hm[1]);
      skipping = parts[0] === "mcp_servers" && parts[1] === serverName;
    }
    if (!skipping) kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n");
}

export function upsertTomlMcpServer(tomlText: string, serverName: string, entry: TomlMcpEntry): string {
  const base = tomlText.trim() ? removeTomlMcpServer(tomlText, serverName).trimEnd() : "";
  const tkey = formatTomlKey(serverName);
  const block: string[] = [`[mcp_servers.${tkey}]`];
  if (entry.command) block.push(`command = ${JSON.stringify(entry.command)}`);
  if (entry.args) block.push(`args = ${JSON.stringify(entry.args)}`);
  if (entry.url) block.push(`url = ${JSON.stringify(entry.url)}`);
  if (entry.startup_timeout_sec !== undefined) {
    block.push(`startup_timeout_sec = ${entry.startup_timeout_sec}`);
  }
  if (entry.enabled === false) block.push("enabled = false");

  if (entry.env && Object.keys(entry.env).length > 0) {
    block.push("");
    block.push(`[mcp_servers.${tkey}.env]`);
    for (const ek of Object.keys(entry.env).sort()) {
      block.push(`${formatTomlKey(ek)} = ${JSON.stringify(entry.env[ek])}`);
    }
  }

  return (base ? `${base}\n\n` : "") + block.join("\n") + "\n";
}
