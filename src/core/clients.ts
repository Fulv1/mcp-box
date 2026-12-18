import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTomlMcpServers, removeTomlMcpServer, upsertTomlMcpServer } from "./toml.js";

export type ConfigFormat = "json" | "vscode_json" | "toml";

export interface McpClientTarget {
  id: string;
  label: string;
  filePath: string;
  format: ConfigFormat;
  processGuardMac?: string;
}

export interface StdioServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface McpBoxSettings {
  clients?: Record<
    string,
    {
      label: string;
      filePath: string;
      format: ConfigFormat;
      processGuardMac?: string;
    }
  >;
  defaultTargets?: string[];
  ignoredBinaries?: string[];
}

export function expandTilde(p: string): string {
  const home = os.homedir();
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return p;
}

export function writeFileAtomic0600(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const suffix = `${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

export function defaultClientTargets(): Record<string, McpClientTarget> {
  const home = os.homedir();
  const plat = os.platform();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");

  const vscodePath =
    plat === "darwin"
      ? path.join(home, "Library", "Application Support", "Code", "User", "mcp.json")
      : plat === "win32"
        ? path.join(appData, "Code", "User", "mcp.json")
        : path.join(home, ".config", "Code", "User", "mcp.json");

  return {
    cursor: {
      id: "cursor",
      label: "Cursor",
      filePath: path.join(home, ".cursor", "mcp.json"),
      format: "json",
    },
    vscode: {
      id: "vscode",
      label: "VS Code",
      filePath: vscodePath,
      format: "vscode_json",
    },
    windsurf: {
      id: "windsurf",
      label: "Windsurf",
      filePath: path.join(home, ".codeium", "windsurf", "mcp_config.json"),
      format: "json",
    },
  };
}

export function loadClientTargets(settingsPath: string): {
  targets: Record<string, McpClientTarget>;
  defaultTargets: string[];
  ignoredBinaries: string[];
} {
  let settings: McpBoxSettings = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as McpBoxSettings;
    } catch {
      settings = {};
    }
  }

  const merged: Record<string, McpClientTarget> = settings.clients ? {} : defaultClientTargets();
  if (settings.clients) {
    for (const [id, spec] of Object.entries(settings.clients)) {
      merged[id] = {
        id,
        label: spec.label || id,
        filePath: expandTilde(spec.filePath),
        format: spec.format,
        processGuardMac: spec.processGuardMac,
      };
    }
  }

  const defaultList =
    settings.defaultTargets && settings.defaultTargets.length > 0
      ? settings.defaultTargets.filter((id) => id in merged)
      : Object.keys(merged).filter((id) => fs.existsSync(path.dirname(merged[id]!.filePath)));

  return { targets: merged, defaultTargets: defaultList, ignoredBinaries: settings.ignoredBinaries || [] };
}

export function isMacAppRunning(processName?: string): boolean {
  if (!processName) return false;
  if (process.env.MCP_BOX_SKIP_PROCESS_GUARD === "1") return false;
  const plat = os.platform();
  if (plat === "darwin") {
    try {
      execFileSync("/usr/bin/pgrep", ["-x", processName], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }
  if (plat === "win32") {
    try {
      const exeName = processName.toLowerCase().endsWith(".exe") ? processName : `${processName}.exe`;
      const out = execFileSync("tasklist.exe", ["/FI", `IMAGENAME eq ${exeName}`, "/NH"], { encoding: "utf8" });
      return out.toLowerCase().includes(exeName.toLowerCase());
    } catch {
      return false;
    }
  }
  return false;
}

export function readServersFromTarget(target: McpClientTarget): Record<string, Record<string, unknown>> {
  if (!fs.existsSync(target.filePath)) return {};
  try {
    const raw = fs.readFileSync(target.filePath, "utf8");
    if (target.format === "toml") {
      return parseTomlMcpServers(raw) as unknown as Record<string, Record<string, unknown>>;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const key = target.format === "vscode_json" ? "servers" : "mcpServers";
    const block = parsed[key];
    return block && typeof block === "object" ? (block as Record<string, Record<string, unknown>>) : {};
  } catch {
    return {};
  }
}

export function upsertServerInTarget(target: McpClientTarget, serverName: string, entry: StdioServerEntry): void {
  if (fs.existsSync(target.filePath)) {
    writeFileAtomic0600(`${target.filePath}.bak-mcpbox`, fs.readFileSync(target.filePath, "utf8"));
  }
  if (target.format === "toml") {
    const cur = fs.existsSync(target.filePath) ? fs.readFileSync(target.filePath, "utf8") : "";
    const updated = upsertTomlMcpServer(cur, serverName, {
      command: entry.command,
      args: entry.args,
      env: entry.env,
      startup_timeout_sec: 60,
    });
    writeFileAtomic0600(target.filePath, updated);
    return;
  }

  let doc: Record<string, unknown> = {};
  if (fs.existsSync(target.filePath)) {
    try {
      doc = JSON.parse(fs.readFileSync(target.filePath, "utf8")) as Record<string, unknown>;
    } catch {
      doc = {};
    }
  }
  const key = target.format === "vscode_json" ? "servers" : "mcpServers";
  const block = (doc[key] && typeof doc[key] === "object" ? doc[key] : {}) as Record<string, unknown>;
  const serialized: Record<string, unknown> =
    target.format === "vscode_json"
      ? { type: "stdio", command: entry.command, args: entry.args }
      : { command: entry.command, args: entry.args };
  if (entry.env && Object.keys(entry.env).length > 0) {
    serialized.env = entry.env;
  }
  block[serverName] = serialized;
  doc[key] = block;
  writeFileAtomic0600(target.filePath, `${JSON.stringify(doc, null, 2)}\n`);
}

export function removeServerFromTarget(
  target: McpClientTarget,
  serverName: string,
  matchPredicate?: (entry: Record<string, unknown>) => boolean,
): boolean {
  if (!fs.existsSync(target.filePath)) return false;
  const current = readServersFromTarget(target);
  const matchingKeys = Object.entries(current)
    .filter(([k, v]) => k === serverName || (matchPredicate ? matchPredicate(v) : false))
    .map(([k]) => k);
  if (matchingKeys.length === 0) return false;

  const rawText = fs.readFileSync(target.filePath, "utf8");
  writeFileAtomic0600(`${target.filePath}.bak-mcpbox`, rawText);

  if (target.format === "toml") {
    let next = rawText;
    for (const k of matchingKeys) {
      next = removeTomlMcpServer(next, k);
    }
    writeFileAtomic0600(target.filePath, next);
    return true;
  }

  const doc = JSON.parse(rawText) as Record<string, unknown>;
  const key = target.format === "vscode_json" ? "servers" : "mcpServers";
  const block = (doc[key] && typeof doc[key] === "object" ? doc[key] : {}) as Record<string, unknown>;
  for (const k of matchingKeys) {
    delete block[k];
  }
  doc[key] = block;
  writeFileAtomic0600(target.filePath, `${JSON.stringify(doc, null, 2)}\n`);
  return true;
}
