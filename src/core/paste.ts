/**
 * Smart parser for MCP configuration blocks copied from GitHub READMEs.
 * Accepts full JSON (`mcpServers` or VS Code `servers`), bare server maps,
 * unwrapped `"name": { ... }` fragments, and JSONC comments / trailing commas.
 * Automatically converts `npx` / `uvx` commands into managed package specs and
 * promotes secret-like `env` keys to `--secret` Keystore references (never storing
 * pasted secret values or placeholders in plaintext config files).
 */

export interface ParsedReadmeServer {
  name: string;
  runtime: "npm" | "uv";
  pkg: string;
  uvWith: string[];
  secrets: string[];
  extraArgs: string[];
  envPairs: string[];
}

const SECRET_ENV_WORDS = ["TOKEN", "SECRET", "PASSWORD", "APIKEY", "API_KEY", "PRIVATE_KEY", "AUTH"];
const ALLOWED_NON_SECRET_ENV = new Set(["NODE_TLS_REJECT_UNAUTHORIZED"]);

export function isLikelySecretEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (ALLOWED_NON_SECRET_ENV.has(upper)) return false;
  return SECRET_ENV_WORDS.some((w) => upper.includes(w));
}

export function stripJsonCommentsAndTrailingCommas(input: string): string {
  // Strip markdown code fences if the user copied ```json ... ```
  let text = input.trim();
  const fenceMatch = text.match(/^```(?:jsonc?|javascript|js)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```\s*$/i);
  if (fenceMatch?.[1]) {
    text = fenceMatch[1].trim();
  }

  let out = "";
  let inStr = false;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += text[++i]!;
      } else if (ch === quote) {
        inStr = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }

  // Remove trailing commas before `}` or `]` outside strings
  let cleaned = "";
  inStr = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!;
    if (inStr) {
      cleaned += ch;
      if (ch === "\\" && i + 1 < out.length) cleaned += out[++i]!;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j++;
      if (out[j] === "}" || out[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  const trimmed = cleaned.trim().replace(/,\s*$/, "");
  if (!trimmed.startsWith("{") && /^"[A-Za-z0-9_.-]+"\s*:/.test(trimmed)) {
    return `{${trimmed}}`;
  }
  return trimmed;
}

function sanitizeServerId(rawName: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "mcp-server";
}

function parseNpxInvocation(args: string[]): { pkg: string; extraArgs: string[] } {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx]!;
    if (a === "-y" || a === "--yes" || a === "-q" || a === "--quiet" || a === "exec" || a === "--") {
      idx++;
      continue;
    }
    if ((a === "-p" || a === "--package") && idx + 1 < args.length) {
      const pkg = args[idx + 1]!;
      return { pkg, extraArgs: args.slice(idx + 2) };
    }
    return { pkg: a, extraArgs: args.slice(idx + 1) };
  }
  throw new Error("Could not find npm package name in npx arguments.");
}

function parseUvxInvocation(args: string[]): { pkg: string; uvWith: string[]; extraArgs: string[] } {
  const uvWith: string[] = [];
  let fromPkg: string | undefined;
  let idx = 0;
  if (args[0] === "tool" && args[1] === "run") {
    idx = 2;
  }
  while (idx < args.length) {
    const a = args[idx]!;
    if (a === "--with" && idx + 1 < args.length) {
      uvWith.push(args[idx + 1]!);
      idx += 2;
      continue;
    }
    if (a === "--from" && idx + 1 < args.length) {
      fromPkg = args[idx + 1]!;
      idx += 2;
      continue;
    }
    if ((a === "-p" || a === "--python") && idx + 1 < args.length) {
      idx += 2;
      continue;
    }
    if (a.startsWith("-")) {
      idx++;
      continue;
    }
    const pkg = fromPkg || a;
    return { pkg, uvWith, extraArgs: args.slice(idx + 1) };
  }
  if (fromPkg) return { pkg: fromPkg, uvWith, extraArgs: [] };
  throw new Error("Could not find Python package name in uvx arguments.");
}

export function parseReadmeMcpSnippet(rawInput: string): ParsedReadmeServer[] {
  const normalized = stripJsonCommentsAndTrailingCommas(rawInput);
  let doc: unknown;
  try {
    doc = JSON.parse(normalized);
  } catch (err) {
    throw new Error(`Invalid JSON snippet: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("Expected a JSON object containing MCP server definitions.");
  }

  const root = doc as Record<string, unknown>;
  let serversMap: Record<string, unknown>;
  if (root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)) {
    serversMap = root.mcpServers as Record<string, unknown>;
  } else if (root.servers && typeof root.servers === "object" && !Array.isArray(root.servers)) {
    serversMap = root.servers as Record<string, unknown>;
  } else if (typeof root.command === "string") {
    serversMap = { "imported-mcp": root };
  } else {
    serversMap = root;
  }

  const parsed: ParsedReadmeServer[] = [];
  for (const [rawKey, rawVal] of Object.entries(serversMap)) {
    if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
    const entry = rawVal as Record<string, unknown>;
    if (typeof entry.command !== "string") continue;

    const cmdBase = entry.command.trim().split(/[\\/]/).pop() || "";
    const rawArgs = Array.isArray(entry.args) ? entry.args.map(String) : [];

    let runtime: "npm" | "uv";
    let pkg: string;
    let uvWith: string[] = [];
    let extraArgs: string[] = [];

    if (cmdBase === "npx" || (cmdBase === "npm" && rawArgs[0] === "exec")) {
      runtime = "npm";
      const res = parseNpxInvocation(cmdBase === "npm" ? rawArgs.slice(1) : rawArgs);
      pkg = res.pkg;
      extraArgs = res.extraArgs;
    } else if (cmdBase === "uvx" || (cmdBase === "uv" && rawArgs[0] === "tool" && rawArgs[1] === "run")) {
      runtime = "uv";
      const res = parseUvxInvocation(rawArgs);
      pkg = res.pkg;
      uvWith = res.uvWith;
      extraArgs = res.extraArgs;
    } else {
      throw new Error(
        `Server "${rawKey}" uses command "${entry.command}". Paste importer supports npx/npm and uvx/uv package snippets.`,
      );
    }

    const secrets: string[] = [];
    const envPairs: string[] = [];
    if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
      for (const [ek, ev] of Object.entries(entry.env as Record<string, unknown>)) {
        const cleanKey = ek.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) continue;
        if (isLikelySecretEnvKey(cleanKey)) {
          secrets.push(cleanKey.toUpperCase());
        } else {
          envPairs.push(`${cleanKey}=${String(ev ?? "")}`);
        }
      }
    }

    parsed.push({
      name: sanitizeServerId(rawKey),
      runtime,
      pkg,
      uvWith,
      secrets,
      extraArgs,
      envPairs,
    });
  }

  if (parsed.length === 0) {
    throw new Error("No runnable stdio MCP server entries found in pasted JSON.");
  }
  return parsed;
}
