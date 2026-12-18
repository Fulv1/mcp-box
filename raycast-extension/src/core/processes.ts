import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";

/**
 * Live MCP process inspector & duplicate detector.
 * Security invariant: NEVER returns raw command-line arguments in `McpProcessInfo`
 * so legacy third-party servers passing tokens on argv can never leak through `ps`.
 */

export interface McpProcessInfo {
  pid: number;
  ppid: number;
  serverName: string;
  hostApp: string;
  rssMb: number;
  cpuPercent: number;
  elapsed: string;
  isDuplicate: boolean;
  instanceCount: number;
}

export interface ProcessReport {
  totalProcesses: number;
  totalRssMb: number;
  duplicateGroups: number;
  reclaimableDuplicateMb: number;
  processes: McpProcessInfo[];
}

interface RawPsRow {
  pid: number;
  ppid: number;
  rssKb: number;
  cpu: number;
  etime: string;
  command: string;
}

const WRAPPER_INTERMEDIATES = new Set([
  "kc",
  "sh",
  "bash",
  "zsh",
  "prompt_security_mcp",
]);

function execPsAsync(): Promise<string> {
  if (os.platform() === "win32") return Promise.resolve("");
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
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const rssKb = Number(m[3]);
    const cpu = Number(m[4]);
    const etime = m[5]!;
    const command = m[6]!;
    map.set(pid, { pid, ppid, rssKb, cpu, etime, command });
  }
  return map;
}

function inferMcpServerName(cmd: string, managedWrappers: Set<string>, binDir: string): string | null {
  const tokens = cmd.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const firstBase = path.basename(tokens[0]!);

  // Skip pure intermediate launchers (their child Node/Python worker holds the real RSS)
  if (WRAPPER_INTERMEDIATES.has(firstBase)) return null;
  // Skip mcp-box itself (`mcp-box ps` / `mcp-box doctor`)
  if (tokens.some((t) => t.includes("mcp-box-runtime") || t.endsWith("/mcp-box"))) return null;

  for (const tok of tokens) {
    const clean = tok.replace(/^["']|["']$/g, "");
    if (!clean || clean.startsWith("-")) continue;
    const base = path.basename(clean);
    if (base === "prompt_security_mcp" || WRAPPER_INTERMEDIATES.has(base)) continue;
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

function resolveHostApp(pid: number, table: Map<number, RawPsRow>): string {
  let cur = table.get(pid)?.ppid ?? 0;
  let hops = 0;
  while (cur > 1 && hops < 25) {
    const row = table.get(cur);
    if (!row) break;
    const appMatch = row.command.match(/\/Applications\/([^/]+)\.app\/Contents\/MacOS\//);
    if (appMatch?.[1] && !row.command.includes("Helper")) {
      return appMatch[1];
    }
    const binBase = path.basename(row.command.split(/\s+/)[0] || "");
    if (["tmux", "fish", "zsh", "bash", "iTerm2", "Terminal", "Warp", "Ghostty"].includes(binBase)) {
      return binBase;
    }
    cur = row.ppid;
    hops++;
  }
  return "background / launchd";
}

export function analyzeMcpProcessesFromPs(
  psOutput: string,
  managedWrappers: Set<string>,
  binDir: string,
): ProcessReport {
  const table = parsePsRows(psOutput);
  const candidates = new Map<number, { row: RawPsRow; serverName: string }>();

  for (const row of table.values()) {
    if (row.pid === process.pid) continue;
    const sname = inferMcpServerName(row.command, managedWrappers, binDir);
    if (sname) {
      candidates.set(row.pid, { row, serverName: sname });
    }
  }

  // Deduplicate parent->child wrapper pairs (keep leaf worker holding actual server runtime, or sum child RSS into parent)
  // If a candidate's parent is ALSO a candidate for the same serverName, drop the thin parent wrapper
  for (const [pid, item] of [...candidates.entries()]) {
    let p = item.row.ppid;
    let depth = 0;
    while (p > 1 && depth < 5) {
      const parentCand = candidates.get(p);
      if (parentCand && parentCand.serverName === item.serverName) {
        // Keep the child worker and fold parent's small RSS in, or drop thin wrapper parent
        item.row.rssKb += parentCand.row.rssKb;
        candidates.delete(p);
        break;
      }
      p = table.get(p)?.ppid ?? 0;
      depth++;
    }
  }

  const byServer = new Map<string, number[]>();
  for (const [pid, item] of candidates) {
    const list = byServer.get(item.serverName) || [];
    list.push(pid);
    byServer.set(item.serverName, list);
  }

  const processes: McpProcessInfo[] = [];
  let totalRssMb = 0;
  let duplicateGroups = 0;
  let reclaimableDuplicateMb = 0;

  for (const [sname, pids] of byServer) {
    const items = pids
      .map((id) => candidates.get(id)!)
      .sort((a, b) => b.row.rssKb - a.row.rssKb);
    const isDup = items.length > 1;
    if (isDup) {
      duplicateGroups += 1;
      for (const extra of items.slice(1)) {
        reclaimableDuplicateMb += extra.row.rssKb / 1024;
      }
    }
    for (const it of items) {
      const mb = Math.round((it.row.rssKb / 1024) * 10) / 10;
      totalRssMb += mb;
      processes.push({
        pid: it.row.pid,
        ppid: it.row.ppid,
        serverName: sname,
        hostApp: resolveHostApp(it.row.pid, table),
        rssMb: mb,
        cpuPercent: it.row.cpu,
        elapsed: it.row.etime,
        isDuplicate: isDup,
        instanceCount: items.length,
      });
    }
  }

  processes.sort((a, b) => b.rssMb - a.rssMb || a.serverName.localeCompare(b.serverName));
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
): Promise<ProcessReport> {
  const out = await execPsAsync();
  return analyzeMcpProcessesFromPs(out, managedWrappers, binDir);
}

export async function killMcpProcessesAsync(
  opts: { pid?: number; serverName?: string; duplicatesOnly?: boolean; force?: boolean },
  managedWrappers: Set<string>,
  binDir: string,
): Promise<{ killed: Array<{ pid: number; serverName: string; hostApp: string; rssMb: number }> }> {
  const report = await inspectRunningMcpProcessesAsync(managedWrappers, binDir);
  let targets: McpProcessInfo[] = [];

  if (opts.pid !== undefined) {
    const match = report.processes.find((p) => p.pid === opts.pid);
    if (!match) {
      throw new Error(`PID ${opts.pid} is not an active MCP server process owned by this user.`);
    }
    targets = [match];
  } else if (opts.duplicatesOnly) {
    // Keep the first instance per serverName, terminate extra duplicate instances
    const seen = new Set<string>();
    for (const p of report.processes) {
      if (seen.has(p.serverName)) {
        targets.push(p);
      } else {
        seen.add(p.serverName);
      }
    }
  } else if (opts.serverName) {
    const q = opts.serverName.toLowerCase();
    targets = report.processes.filter(
      (p) => p.serverName.toLowerCase() === q || p.serverName.toLowerCase() === `${q}-mcp`,
    );
    if (targets.length === 0) {
      throw new Error(`No running MCP process matches "${opts.serverName}".`);
    }
  }

  const sig: NodeJS.Signals = opts.force ? "SIGKILL" : "SIGTERM";
  const killed: Array<{ pid: number; serverName: string; hostApp: string; rssMb: number }> = [];
  for (const t of targets) {
    try {
      process.kill(t.pid, sig);
      killed.push({ pid: t.pid, serverName: t.serverName, hostApp: t.hostApp, rssMb: t.rssMb });
    } catch {
      // already exited
    }
  }
  return { killed };
}
