import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { McpClientTarget, readServersFromTarget } from "./clients.js";

/**
 * Live MCP process inspector & duplicate detector.
 *
 * Resolves generic worker binaries (`mcp-remote`, multi-profile connectors,
 * `server-filesystem`, etc.) back to their exact configured logical MCP server name
 * (`slack-workspace`, `secops-prod`, `network-readonly`, etc.) and host session
 * without EVER exposing secret values or raw command-line strings.
 */

export interface McpProcessSibling {
  pid: number;
  hostApp: string;
  hostSessionPid: number;
  rssMb: number;
  elapsed: string;
}

export interface McpProcessInfo {
  pid: number;
  ppid: number;
  logicalName: string;
  binaryName: string;
  targetDetail: string;
  keystoreVars: string[];
  hostApp: string;
  hostSessionPid: number;
  rssMb: number;
  cpuPercent: number;
  elapsed: string;
  isDuplicate: boolean;
  instanceCount: number;
  siblings: McpProcessSibling[];
}

export interface ProcessReport {
  totalProcesses: number;
  totalRssMb: number;
  duplicateGroups: number;
  reclaimableDuplicateMb: number;
  processes: McpProcessInfo[];
}

export interface ConfiguredServerIndexEntry {
  logicalName: string;
  remoteHost?: string;
  keystoreVars: string[];
  wrapperBase?: string;
  dirHint?: string;
}

interface RawPsRow {
  pid: number;
  ppid: number;
  rssKb: number;
  cpu: number;
  etime: string;
  command: string;
}

const SHELL_INTERMEDIATES = new Set(["kc", "sh", "bash", "zsh", "prompt_security_mcp", "disclaimer"]);

export function buildConfiguredServerIndex(targets: Record<string, McpClientTarget>): ConfiguredServerIndexEntry[] {
  const seen = new Map<string, ConfiguredServerIndexEntry>();
  for (const target of Object.values(targets)) {
    const rawMap = readServersFromTarget(target);
    for (const [logicalName, rawVal] of Object.entries(rawMap)) {
      if (!rawVal || typeof rawVal !== "object" || seen.has(logicalName)) continue;
      const obj = rawVal as Record<string, unknown>;
      const cmd = typeof obj.command === "string" ? obj.command : "";
      const args = Array.isArray(obj.args) ? obj.args.map(String) : [];
      const allTokens = [cmd, ...args].filter(Boolean);

      let remoteHost: string | undefined;
      const keystoreVars: string[] = [];
      let wrapperBase: string | undefined;
      let dirHint: string | undefined;

      if (typeof obj.url === "string") {
        try {
          remoteHost = new URL(obj.url).host;
        } catch {
          // ignore
        }
      }

      const execIdx = args.indexOf("exec");
      const sepIdx = args.indexOf("--");
      if ((path.basename(cmd) === "kc" || cmd.includes("kc-keychain")) && execIdx === 0 && sepIdx > 1) {
        for (const spec of args.slice(1, sepIdx)) {
          keystoreVars.push(spec.includes("=") ? spec.split("=", 2)[1]! : spec);
        }
      }

      for (const tok of allTokens) {
        if (tok.startsWith("https://") || tok.startsWith("http://")) {
          try {
            remoteHost = new URL(tok).host;
          } catch {
            // ignore
          }
        } else if (tok.includes("/.local/bin/")) {
          wrapperBase = path.basename(tok);
        } else if (tok.startsWith("/") && !tok.includes("/bin/") && !tok.includes("node_modules") && !tok.endsWith(".json") && !tok.endsWith(".js") && !tok.endsWith(".py")) {
          dirHint = path.basename(tok);
        }
      }

      seen.set(logicalName, { logicalName, remoteHost, keystoreVars, wrapperBase, dirHint });
    }
  }
  return [...seen.values()];
}

function execPsAsync(): Promise<string> {
  if (os.platform() === "win32") {
    return new Promise((resolve) => {
      execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress",
        ],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        (_err, stdout) => {
          if (!stdout || !stdout.trim()) {
            resolve("");
            return;
          }
          try {
            const raw = JSON.parse(stdout.trim());
            const arr = Array.isArray(raw) ? raw : [raw];
            const lines: string[] = [];
            for (const p of arr) {
              if (!p || typeof p !== "object") continue;
              const pid = Number(p.ProcessId || 0);
              const ppid = Number(p.ParentProcessId || 0);
              const rssKb = Math.round(Number(p.WorkingSetSize || 0) / 1024);
              const cmd = String(p.CommandLine || p.ExecutablePath || p.Name || "").replace(/\r?\n/g, " ").trim();
              if (pid > 0 && cmd) {
                lines.push(`${pid} ${ppid} ${rssKb} 0.0 - ${cmd}`);
              }
            }
            resolve(lines.join("\n"));
          } catch {
            resolve("");
          }
        },
      );
    });
  }
  return new Promise((resolve) => {
    execFile(
      "/bin/ps",
      ["-Ao", "pid=,ppid=,rss=,pcpu=,etime=,command="],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      (_err, stdout) => resolve(stdout ?? ""),
    );
  });
}

export function parsePsRows(psOutput: string): Map<number, RawPsRow> {
  const map = new Map<number, RawPsRow>();
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    map.set(Number(m[1]), {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      rssKb: Number(m[3]),
      cpu: Number(m[4]),
      etime: m[5]!,
      command: m[6]!,
    });
  }
  return map;
}

function isKcExecProcess(cmd: string): boolean {
  if (cmd.includes("kc-keychain/dist/cli.js") && /\bexec\b/.test(cmd)) return true;
  const toks = cmd.trim().split(/\s+/);
  return path.basename(toks[0] || "") === "kc" && toks[1] === "exec";
}

function extractKcExecVars(cmd: string): string[] {
  const toks = cmd.trim().split(/\s+/);
  const execIdx = toks.indexOf("exec");
  const sepIdx = toks.indexOf("--");
  if (execIdx < 0 || sepIdx <= execIdx) return [];
  const out: string[] = [];
  for (const raw of toks.slice(execIdx + 1, sepIdx)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*(=[A-Za-z_][A-Za-z0-9_]*)?$/.test(raw)) {
      out.push(raw.includes("=") ? raw.split("=", 2)[1]! : raw);
    }
  }
  return out;
}

function inferBinaryName(cmd: string, managedWrappers: Set<string>, binDir: string): string | null {
  if (isKcExecProcess(cmd)) return null;
  const tokens = cmd.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const firstBase = path.basename(tokens[0]!);
  if (SHELL_INTERMEDIATES.has(firstBase)) return null;
  if (tokens.some((t) => t.includes("mcp-box-runtime") || t.endsWith("/mcp-box"))) return null;

  for (const tok of tokens) {
    const clean = tok.replace(/^["']|["']$/g, "");
    if (!clean || clean.startsWith("-")) continue;
    const base = path.basename(clean);
    if (SHELL_INTERMEDIATES.has(base)) continue;
    if (managedWrappers.has(base)) return base;
    if (clean.startsWith(binDir + path.sep) && (base.includes("mcp") || managedWrappers.has(base))) {
      return base;
    }
    const nmMatch = clean.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
    if (nmMatch?.[1] && nmMatch[1].toLowerCase().includes("mcp")) {
      const pkgLeaf = nmMatch[1].split("/").pop()!.replace(/^server-/, "").replace(/^mcp-/, "");
      if (managedWrappers.has(`${pkgLeaf}-mcp`)) return `${pkgLeaf}-mcp`;
      if (managedWrappers.has(`mcp-server-${pkgLeaf}`)) return `mcp-server-${pkgLeaf}`;
      return nmMatch[1];
    }
    const uvMatch = clean.match(/\/uv\/tools\/([^/]+)\//);
    if (uvMatch?.[1] && (uvMatch[1].includes("mcp") || managedWrappers.has(uvMatch[1]))) {
      return uvMatch[1];
    }
    if (clean.includes("/s1-secops-mcp/")) {
      return "s1-secops-mcp";
    }
    const extMatch = clean.match(/Application Support\/[^/]+\/[^/]*Extensions\/([^/]+)\//);
    if (extMatch?.[1]) {
      return extMatch[1].split(".").slice(-1)[0] || extMatch[1];
    }
    if (/^[a-z0-9_-]+-mcp(?:-server|-plus)?$/i.test(base) || /^mcp-[a-z0-9_-]+$/i.test(base) || base === "gti_mcp") {
      return base;
    }
  }
  return null;
}

function resolveLineageContext(
  pid: number,
  binaryName: string,
  table: Map<number, RawPsRow>,
  configIndex: ConfiguredServerIndexEntry[],
): {
  logicalName: string;
  targetDetail: string;
  keystoreVars: string[];
  hostApp: string;
  hostSessionPid: number;
  extraWrapperRssKb: number;
} {
  let guardLogicalName: string | undefined;
  let remoteHost: string | undefined;
  let dirHint: string | undefined;
  const keystoreVars: string[] = [];
  let hostApp = "background / launchd";
  let hostSessionPid = 0;
  let extraWrapperRssKb = 0;

  let cur: number | undefined = pid;
  let hops = 0;
  while (cur && cur > 1 && hops < 25) {
    const row = table.get(cur);
    if (!row) break;

    if (cur !== pid && isKcExecProcess(row.command)) {
      extraWrapperRssKb += row.rssKb;
      for (const v of extractKcExecVars(row.command)) {
        if (!keystoreVars.includes(v)) keystoreVars.push(v);
      }
    }

    const toks = row.command.trim().split(/\s+/);
    const exeBase = path.basename(toks[0] || "");
    if (exeBase === "prompt_security_mcp" && toks.length >= 3 && /^[A-Za-z0-9_.-]+$/.test(toks[2]!)) {
      guardLogicalName = guardLogicalName || toks[2]!;
    }

    if (hops <= 3) {
      for (const t of toks.slice(1)) {
        const clean = t.replace(/^["']|["']$/g, "");
        if (!remoteHost && (clean.startsWith("https://") || clean.startsWith("http://"))) {
          try {
            remoteHost = new URL(clean).host;
          } catch {
            // ignore malformed URL
          }
        } else if (
          !dirHint &&
          (binaryName.includes("filesystem") || binaryName.includes("obsidian-vault")) &&
          clean.startsWith("/") &&
          !clean.includes("node_modules") &&
          !clean.endsWith(".js")
        ) {
          dirHint = path.basename(clean);
        }
      }
    }

    const appMatch = row.command.match(/\/Applications\/([^/]+)\.app\/Contents\/MacOS\/([^/\s]+)/);
    if (appMatch?.[1] && !row.command.includes("Helper")) {
      hostApp = appMatch[1];
      if (!hostSessionPid) hostSessionPid = row.pid;
      break;
    }
    const winExeMatch = row.command.match(/([A-Za-z0-9_.-]+)\.exe\b/i);
    if (
      winExeMatch?.[1] &&
      !["node", "python", "python3", "cmd", "conhost", "powershell", "pwsh", "uv"].includes(winExeMatch[1].toLowerCase())
    ) {
      hostApp = winExeMatch[1];
      if (!hostSessionPid) hostSessionPid = row.pid;
      break;
    }
    if (row.ppid > 1 && !hostSessionPid) {
      const parentRow = table.get(row.ppid);
      if (parentRow && /\/Applications\/([^/]+)\.app\/Contents\/MacOS\//.test(parentRow.command)) {
        hostSessionPid = row.pid;
      }
    }
    if (["tmux", "fish", "zsh", "bash"].includes(exeBase) && !hostSessionPid) {
      hostSessionPid = row.pid;
      if (hostApp === "background / launchd") {
        hostApp = exeBase;
      }
    }

    cur = row.ppid;
    hops++;
  }

  // Resolve exact logical MCP server name:
  // 1. Explicit guard wrapper argument (100% exact when present)
  let logicalName = guardLogicalName;

  // 2. Match against configured client entries by (keystoreVars + binary) or (remoteHost)
  if (!logicalName && keystoreVars.length > 0) {
    const byVars = configIndex.find(
      (c) => c.keystoreVars.length > 0 && c.keystoreVars.every((v) => keystoreVars.includes(v)),
    );
    if (byVars) logicalName = byVars.logicalName;
  }
  if (!logicalName && remoteHost) {
    const hostMatches = configIndex.filter((c) => c.remoteHost === remoteHost);
    if (hostMatches.length === 1) {
      logicalName = hostMatches[0]!.logicalName;
    } else if (hostMatches.length > 1) {
      logicalName = `mcp-remote (${remoteHost})`;
    } else {
      logicalName = `mcp-remote (${remoteHost})`;
    }
  }
  if (!logicalName) {
    const byWrapper = configIndex.filter((c) => c.wrapperBase === binaryName);
    if (byWrapper.length === 1) {
      logicalName = byWrapper[0]!.logicalName;
    }
  }
  if (!logicalName) {
    logicalName = binaryName.replace(/-mcp$/, "");
  }

  // Build crisp, human-readable target detail (zero secrets!)
  const detailParts: string[] = [];
  if (logicalName !== binaryName) {
    detailParts.push(binaryName);
  }
  if (remoteHost) {
    detailParts.push(`-> ${remoteHost}`);
  } else if (dirHint) {
    detailParts.push(`-> ${dirHint}`);
  }
  if (keystoreVars.length > 0) {
    detailParts.push(`kc:${keystoreVars[0]}${keystoreVars.length > 1 ? `+${keystoreVars.length - 1}` : ""}`);
  }

  return {
    logicalName,
    targetDetail: detailParts.join(" ") || binaryName,
    keystoreVars,
    hostApp,
    hostSessionPid: hostSessionPid || (table.get(pid)?.ppid ?? 0),
    extraWrapperRssKb,
  };
}

export function analyzeMcpProcessesFromPs(
  psOutput: string,
  managedWrappers: Set<string>,
  binDir: string,
  configIndex: ConfiguredServerIndexEntry[] = [],
): ProcessReport {
  const table = parsePsRows(psOutput);
  const candidates = new Map<number, { row: RawPsRow; binaryName: string }>();

  for (const row of table.values()) {
    if (row.pid === process.pid) continue;
    const bname = inferBinaryName(row.command, managedWrappers, binDir);
    if (bname) {
      candidates.set(row.pid, { row: { ...row }, binaryName: bname });
    }
  }

  // Fold parent->child pairs of the same MCP server binary (e.g. shell wrapper -> node/python worker)
  for (const [pid, item] of [...candidates.entries()]) {
    let p = item.row.ppid;
    let depth = 0;
    while (p > 1 && depth < 5) {
      const parentCand = candidates.get(p);
      if (parentCand && parentCand.binaryName === item.binaryName) {
        item.row.rssKb += parentCand.row.rssKb;
        candidates.delete(p);
        break;
      }
      p = table.get(p)?.ppid ?? 0;
      depth++;
    }
  }

  const enriched = [...candidates.values()].map(({ row, binaryName }) => {
    const ctx = resolveLineageContext(row.pid, binaryName, table, configIndex);
    const totalKb = row.rssKb + ctx.extraWrapperRssKb;
    return {
      pid: row.pid,
      ppid: row.ppid,
      logicalName: ctx.logicalName,
      binaryName,
      targetDetail: ctx.targetDetail,
      keystoreVars: ctx.keystoreVars,
      hostApp: ctx.hostApp,
      hostSessionPid: ctx.hostSessionPid,
      rssKb: totalKb,
      rssMb: Math.round((totalKb / 1024) * 10) / 10,
      cpuPercent: row.cpu,
      elapsed: row.etime,
    };
  });

  // Group duplicates STRICTLY by `logicalName` (never lumping distinct tenants or RO/FW profiles together!)
  const byLogical = new Map<string, typeof enriched>();
  for (const item of enriched) {
    const list = byLogical.get(item.logicalName) || [];
    list.push(item);
    byLogical.set(item.logicalName, list);
  }

  const processes: McpProcessInfo[] = [];
  let totalRssMb = 0;
  let duplicateGroups = 0;
  let reclaimableDuplicateMb = 0;

  for (const [, group] of byLogical) {
    group.sort((a, b) => b.rssKb - a.rssKb || a.pid - b.pid);
    const isDup = group.length > 1;
    if (isDup) {
      duplicateGroups += 1;
      for (const extra of group.slice(1)) {
        reclaimableDuplicateMb += extra.rssKb / 1024;
      }
    }
    const siblings: McpProcessSibling[] = group.map((g) => ({
      pid: g.pid,
      hostApp: g.hostApp,
      hostSessionPid: g.hostSessionPid,
      rssMb: g.rssMb,
      elapsed: g.elapsed,
    }));

    for (const g of group) {
      totalRssMb += g.rssMb;
      processes.push({
        pid: g.pid,
        ppid: g.ppid,
        logicalName: g.logicalName,
        binaryName: g.binaryName,
        targetDetail: g.targetDetail,
        keystoreVars: g.keystoreVars,
        hostApp: g.hostApp,
        hostSessionPid: g.hostSessionPid,
        rssMb: g.rssMb,
        cpuPercent: g.cpuPercent,
        elapsed: g.elapsed,
        isDuplicate: isDup,
        instanceCount: group.length,
        siblings,
      });
    }
  }

  processes.sort((a, b) => b.rssMb - a.rssMb || a.logicalName.localeCompare(b.logicalName));
  return {
    totalProcesses: processes.length,
    totalRssMb: Math.round(totalRssMb * 10) / 10,
    duplicateGroups,
    reclaimableDuplicateMb: Math.round(reclaimableDuplicateMb * 10) / 10,
    processes,
  };
}

export async function inspectRunningMcpProcessesAsync(
  managedWrappers: Set<string>,
  binDir: string,
  configIndex: ConfiguredServerIndexEntry[] = [],
): Promise<ProcessReport> {
  const out = await execPsAsync();
  return analyzeMcpProcessesFromPs(out, managedWrappers, binDir, configIndex);
}

export async function killMcpProcessesAsync(
  opts: { pid?: number; serverName?: string; duplicatesOnly?: boolean; force?: boolean },
  managedWrappers: Set<string>,
  binDir: string,
  configIndex: ConfiguredServerIndexEntry[] = [],
): Promise<{ killed: Array<{ pid: number; logicalName: string; hostApp: string; rssMb: number }> }> {
  const report = await inspectRunningMcpProcessesAsync(managedWrappers, binDir, configIndex);
  let targets: McpProcessInfo[] = [];

  if (opts.pid !== undefined) {
    const match = report.processes.find((p) => p.pid === opts.pid);
    if (!match) {
      throw new Error(`PID ${opts.pid} is not an active MCP server process owned by this user.`);
    }
    targets = [match];
  } else if (opts.duplicatesOnly) {
    const seen = new Set<string>();
    for (const p of report.processes) {
      if (seen.has(p.logicalName)) {
        targets.push(p);
      } else {
        seen.add(p.logicalName);
      }
    }
  } else if (opts.serverName) {
    const q = opts.serverName.toLowerCase();
    targets = report.processes.filter(
      (p) =>
        p.logicalName.toLowerCase() === q ||
        p.binaryName.toLowerCase() === q ||
        p.binaryName.toLowerCase() === `${q}-mcp`,
    );
    if (targets.length === 0) {
      throw new Error(`No running MCP process matches "${opts.serverName}".`);
    }
  }

  const sig: NodeJS.Signals = opts.force ? "SIGKILL" : "SIGTERM";
  const killed: Array<{ pid: number; logicalName: string; hostApp: string; rssMb: number }> = [];
  for (const t of targets) {
    try {
      if (os.platform() === "win32") {
        await new Promise<void>((resolve) => {
          const tkArgs = opts.force ? ["/PID", String(t.pid), "/T", "/F"] : ["/PID", String(t.pid), "/T"];
          execFile("taskkill.exe", tkArgs, () => resolve());
        });
      } else {
        process.kill(t.pid, sig);
      }
      killed.push({ pid: t.pid, logicalName: t.logicalName, hostApp: t.hostApp, rssMb: t.rssMb });
    } catch {
      // already exited
    }
  }
  return { killed };
}
