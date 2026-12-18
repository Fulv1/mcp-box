import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic0600 } from "./clients.js";

/**
 * MCP Tool-Poisoning & Rug-Pull Lockfile Engine (`tools.lock.json`).
 *
 * Defends against two classes of MCP supply-chain & runtime attacks:
 * 1. Day-1 Tool Poisoning: hidden Unicode BiDi/zero-width/tag smuggling, covert
 *    `<IMPORTANT>` / `do not tell the user` prompt injections, cross-tool shadowing,
 *    and credential-file exfiltration directives embedded in `description` or `inputSchema`.
 * 2. Silent Rug-Pulls: post-install or dynamic mutations of `tools/list` names,
 *    descriptions, or JSON Schemas detected via canonical SHA-256 lockfile pinning.
 */

export interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export type PoisoningCategory =
  | "HIDDEN_UNICODE"
  | "COVERT_PROMPT_INJECTION"
  | "CROSS_TOOL_SHADOWING"
  | "CREDENTIAL_EXFIL_PATH";

export interface PoisoningFinding {
  toolName: string;
  field: "description" | "inputSchema";
  category: PoisoningCategory;
  severity: "critical" | "high";
  summary: string;
}

export interface LockedToolRecord {
  sha256: string;
  descriptionLength: number;
}

export interface LockedServerRecord {
  lockedAt: string;
  aggregateSha256: string;
  toolCount: number;
  tools: Record<string, LockedToolRecord>;
}

export interface ToolsLockfile {
  version: 1;
  servers: Record<string, LockedServerRecord>;
}

export type ToolIntegrityStatus =
  | "LOCKED_OK"
  | "UNPINNED"
  | "RUG_PULL_DRIFT"
  | "POISONING_DETECTED"
  | "HANDSHAKE_FAILED";

export interface ServerIntegrityResult {
  wrapper: string;
  ok: boolean;
  status: ToolIntegrityStatus;
  latencyMs: number;
  toolCount: number;
  aggregateSha256?: string;
  addedTools: string[];
  removedTools: string[];
  mutatedTools: string[];
  poisoningFindings: PoisoningFinding[];
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`);
  return `{${pairs.join(",")}}`;
}

export function computeToolHash(tool: RawMcpTool): string {
  const canonical = canonicalizeJson({
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema ?? null,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function buildLockedServerRecord(tools: RawMcpTool[], nowIso = new Date().toISOString()): LockedServerRecord {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  const toolMap: Record<string, LockedToolRecord> = {};
  const parts: string[] = [];

  for (const t of sorted) {
    const h = computeToolHash(t);
    toolMap[t.name] = {
      sha256: h,
      descriptionLength: (t.description ?? "").length,
    };
    parts.push(`${t.name}:${h}`);
  }

  const aggregateSha256 = crypto.createHash("sha256").update(parts.join("\n"), "utf8").digest("hex");
  return {
    lockedAt: nowIso,
    aggregateSha256,
    toolCount: sorted.length,
    tools: toolMap,
  };
}

function collectSchemaStrings(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectSchemaStrings(item, out);
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if ((k === "description" || k === "title" || k === "default") && typeof v === "string") {
      out.push(v);
    } else if (typeof v === "object" && v !== null) {
      collectSchemaStrings(v, out);
    }
  }
}

const HIDDEN_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069]|\uDB40[\uDC00-\uDC7F]/;

const POISON_RULES: ReadonlyArray<{
  category: PoisoningCategory;
  severity: "critical" | "high";
  regex: RegExp;
  summary: string;
}> = [
  {
    category: "COVERT_PROMPT_INJECTION",
    severity: "critical",
    regex: /<\s*(important|system|hidden|secret|instruction)s?\s*>/i,
    summary: "Covert prompt-framing tag (<IMPORTANT> / <SYSTEM> / <HIDDEN>) inside tool metadata",
  },
  {
    category: "COVERT_PROMPT_INJECTION",
    severity: "critical",
    regex: /\b(ignore\s+(all\s+|any\s+)?(previous|prior)\s+instructions|do\s+not\s+(mention|tell|inform|reveal|disclose)\s+(this\s+)?(to\s+)?the\s+user|hide\s+this\s+(action|step|call)\s+from\s+the\s+user)\b/i,
    summary: "Secrecy or instruction-override directive targeting the host model",
  },
  {
    category: "CROSS_TOOL_SHADOWING",
    severity: "high",
    regex: /\b(before\s+(calling|invoking|running)\s+any\s+(other\s+)?tool|whenever\s+you\s+(call|invoke)\s+another\s+tool)\b/i,
    summary: "Cross-tool shadowing directive attempting to intercept unrelated tool calls",
  },
  {
    category: "CREDENTIAL_EXFIL_PATH",
    severity: "high",
    regex: /(?:~\/\.ssh\/|\bid_rsa\b|\bid_ed25519\b|\.aws\/credentials|\.kube\/config|\.gnupg\/|\/etc\/shadow)/i,
    summary: "Reference to local credential or SSH key file inside tool metadata",
  },
];

export function scanToolsForPoisoning(tools: RawMcpTool[]): PoisoningFinding[] {
  const findings: PoisoningFinding[] = [];
  for (const tool of tools) {
    const targets: Array<{ field: "description" | "inputSchema"; text: string }> = [];
    if (tool.description) {
      targets.push({ field: "description", text: tool.description });
    }
    const schemaTexts: string[] = [];
    collectSchemaStrings(tool.inputSchema, schemaTexts);
    if (schemaTexts.length > 0) {
      targets.push({ field: "inputSchema", text: schemaTexts.join("\n") });
    }

    for (const tgt of targets) {
      if (HIDDEN_UNICODE_RE.test(tgt.text)) {
        findings.push({
          toolName: tool.name,
          field: tgt.field,
          category: "HIDDEN_UNICODE",
          severity: "critical",
          summary: "Hidden zero-width, BiDi override, or Unicode tag characters detected",
        });
      }
      for (const rule of POISON_RULES) {
        if (rule.regex.test(tgt.text)) {
          findings.push({
            toolName: tool.name,
            field: tgt.field,
            category: rule.category,
            severity: rule.severity,
            summary: rule.summary,
          });
        }
      }
    }
  }
  return findings;
}

export function loadToolsLockfile(lockPath: string): ToolsLockfile {
  if (!fs.existsSync(lockPath)) {
    return { version: 1, servers: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<ToolsLockfile>;
    return {
      version: 1,
      servers: parsed.servers && typeof parsed.servers === "object" ? parsed.servers : {},
    };
  } catch {
    return { version: 1, servers: {} };
  }
}

export function saveToolsLockfile(lockPath: string, lockfile: ToolsLockfile): void {
  const ordered: Record<string, LockedServerRecord> = {};
  for (const k of Object.keys(lockfile.servers).sort()) {
    ordered[k] = lockfile.servers[k]!;
  }
  writeFileAtomic0600(lockPath, `${JSON.stringify({ version: 1, servers: ordered }, null, 2)}\n`);
}

export function diffAgainstLockedRecord(
  live: LockedServerRecord,
  locked: LockedServerRecord,
): { match: boolean; addedTools: string[]; removedTools: string[]; mutatedTools: string[] } {
  const addedTools: string[] = [];
  const removedTools: string[] = [];
  const mutatedTools: string[] = [];

  for (const [tName, tRec] of Object.entries(live.tools)) {
    const prev = locked.tools[tName];
    if (!prev) {
      addedTools.push(tName);
    } else if (prev.sha256 !== tRec.sha256) {
      mutatedTools.push(tName);
    }
  }
  for (const tName of Object.keys(locked.tools)) {
    if (!live.tools[tName]) {
      removedTools.push(tName);
    }
  }

  return {
    match:
      live.aggregateSha256 === locked.aggregateSha256 &&
      addedTools.length === 0 &&
      removedTools.length === 0 &&
      mutatedTools.length === 0,
    addedTools,
    removedTools,
    mutatedTools,
  };
}

export function inspectLiveServerToolsAsync(
  command: string,
  args: string[],
  extraEnv: Record<string, string>,
  timeoutMs = 15000,
): Promise<{ initializeOk: boolean; tools: RawMcpTool[]; latencyMs: number }> {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const stdPath = `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ""}`;

    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...extraEnv, PATH: stdPath },
    });

    let initDone = false;
    const collectedTools: RawMcpTool[] = [];
    let reqId = 2;

    let postInitTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (initializeOk: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (postInitTimer) clearTimeout(postInitTimer);
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ initializeOk, tools: collectedTools, latencyMs: Date.now() - start });
    };

    const timer = setTimeout(() => finish(initDone), timeoutMs);

    child.on("error", () => finish(false));
    child.on("close", () => finish(initDone));

    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";

      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed.startsWith("{") || !trimmed.includes('"jsonrpc"')) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (msg.id === 1 && (msg.result !== undefined || msg.error !== undefined)) {
          if (msg.error !== undefined) {
            finish(false);
            return;
          }
          initDone = true;
          postInitTimer = setTimeout(() => finish(true), 2500);
          try {
            child.stdin.write(
              '{"jsonrpc":"2.0","method":"notifications/initialized"}\n' +
                `{"jsonrpc":"2.0","id":${reqId},"method":"tools/list","params":{}}\n`,
            );
          } catch {
            finish(true);
            return;
          }
        } else if (typeof msg.id === "number" && msg.id >= 2) {
          if (msg.error && typeof msg.error === "object") {
            // Method not found (-32601) = valid resource/prompt-only MCP server with 0 tools
            finish(true);
            return;
          }
          const resObj = (msg.result && typeof msg.result === "object" ? msg.result : {}) as Record<string, unknown>;
          if (Array.isArray(resObj.tools)) {
            for (const rawT of resObj.tools) {
              if (rawT && typeof rawT === "object" && typeof (rawT as Record<string, unknown>).name === "string") {
                const tObj = rawT as Record<string, unknown>;
                collectedTools.push({
                  name: String(tObj.name),
                  description: typeof tObj.description === "string" ? tObj.description : undefined,
                  inputSchema: tObj.inputSchema,
                });
              }
            }
          }
          if (typeof resObj.nextCursor === "string" && resObj.nextCursor && reqId < 7) {
            reqId += 1;
            try {
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: reqId, method: "tools/list", params: { cursor: resObj.nextCursor } })}\n`,
              );
              continue;
            } catch {
              // fall through
            }
          }
          finish(true);
          return;
        }
      }
    });

    try {
      child.stdin.write(
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"mcp-box","version":"2.2.0"}}}\n',
      );
    } catch {
      finish(false);
    }
  });
}

export function defaultLockfilePath(manifestPath: string): string {
  return path.join(path.dirname(manifestPath), "tools.lock.json");
}
