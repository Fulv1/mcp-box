import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  McpClientTarget,
  StdioServerEntry,
  expandTilde,
  isMacAppRunning,
  loadClientTargets,
  readServersFromTarget,
  removeServerFromTarget,
  upsertServerInTarget,
  writeFileAtomic0600,
} from "./clients.js";
import {
  PoisoningFinding,
  ServerIntegrityResult,
  ToolIntegrityStatus,
  ToolsLockfile,
  buildLockedServerRecord,
  defaultLockfilePath,
  diffAgainstLockedRecord,
  inspectLiveServerToolsAsync,
  loadToolsLockfile,
  saveToolsLockfile,
  scanToolsForPoisoning,
} from "./lockfile.js";
import { ParsedReadmeServer, parseReadmeMcpSnippet } from "./paste.js";
import {
  McpProcessInfo,
  McpProcessSibling,
  ProcessReport,
  buildConfiguredServerIndex,
  inspectRunningMcpProcessesAsync,
  killMcpProcessesAsync,
} from "./processes.js";
import {
  SandboxSpec,
  buildDarwinSeatbeltProfile,
  describeSandboxBackend,
  removeSandboxProfileIfPresent,
  sandboxProfilePath,
  wrapPosixCommandWithSandbox,
} from "./sandbox.js";

export { parseReadmeMcpSnippet, scanToolsForPoisoning, buildDarwinSeatbeltProfile, describeSandboxBackend };
export type {
  ParsedReadmeServer,
  McpProcessInfo,
  McpProcessSibling,
  ProcessReport,
  PoisoningFinding,
  SandboxSpec,
  ServerIntegrityResult,
  ToolIntegrityStatus,
};

export type ServerKind = "npm" | "uv" | "staged" | "other";

export interface ManifestServerSpec {
  package?: string;
  bin?: string;
  wrapper?: string;
  server_name?: string;
  source?: string;
  files?: string[];
  npm_install?: boolean;
  secrets?: string[];
  args?: string[];
  env?: Record<string, string>;
  sandbox?: SandboxSpec;
  skip?: boolean;
  note?: string;
}

export interface McpBoxManifest {
  npm?: Record<string, ManifestServerSpec>;
  uv?: Record<string, ManifestServerSpec>;
  staged?: Record<string, ManifestServerSpec>;
  other?: Record<string, ManifestServerSpec>;
}

export interface EnginePaths {
  home: string;
  binDir: string;
  shareDir: string;
  nodePrefixDir: string;
  manifestPath: string;
  settingsPath: string;
  nodeBin: string;
  kcBin: string | null;
  kcService: string;
}

export interface SecretPresence {
  spec: string;
  sourceKey: string;
  presentInKeystore: boolean;
}

export interface ManagedServerInfo {
  name: string;
  wrapper: string;
  wrapperPath: string;
  installed: boolean;
  kind: ServerKind;
  package?: string;
  source?: string;
  note?: string;
  skipDoctor: boolean;
  secrets: SecretPresence[];
  clients: Record<string, { label: string; enabled: boolean; serverKey?: string }>;
  raycastSnippet: {
    command: string;
    arguments: string[];
    environment: Record<string, string>;
  };
  toolLock: {
    lockedAt: string;
    toolCount: number;
    aggregateSha8: string;
  } | null;
  sandbox: SandboxSpec | null;
}

export interface DoctorEntryResult {
  wrapper: string;
  ok: boolean;
  status: "OK" | "FAILED" | "MISSING";
  latencyMs: number;
  toolCount: number;
  integrityStatus: ToolIntegrityStatus;
  addedTools: string[];
  removedTools: string[];
  mutatedTools: string[];
  poisoningFindings: PoisoningFinding[];
}

export interface DoctorReport {
  ok: boolean;
  problems: number;
  kcAvailable: boolean;
  results: DoctorEntryResult[];
  drift: string[];
}

const VALID_SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KEYSTORE_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const SECRET_ENV_WORDS = ["TOKEN", "SECRET", "PASSWORD", "APIKEY", "API_KEY", "PRIVATE_KEY", "AUTH"];
const ALLOWED_AUTH_ENV = new Set(["NODE_TLS_REJECT_UNAUTHORIZED"]);

const DEFAULT_IGNORED_BINARIES = new Set([
  "kc",
  "mcp-box",
  "mcp-box-weekly",
  "mcp-proxy",
  "mcp-reverse-proxy",
]);

function findExecutable(name: string, candidates: string[]): string | null {
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // continue
    }
  }
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const d of pathDirs) {
    const full = path.join(d, os.platform() === "win32" ? `${name}.exe` : name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // continue
    }
  }
  return null;
}

export function resolveEnginePaths(): EnginePaths {
  const home = os.homedir();
  const isWin = os.platform() === "win32";
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const binDir = process.env.MCP_BOX_BIN_DIR || path.join(home, ".local", "bin");
  const shareDir =
    process.env.MCP_BOX_SHARE_DIR ||
    (isWin ? path.join(localAppData, "mcp-box", "servers") : path.join(home, ".local", "share", "mcp-servers"));
  const configRoot =
    process.env.MCP_BOX_CONFIG_DIR ||
    (isWin ? path.join(localAppData, "mcp-box") : path.join(home, ".config", "mcp-box"));

  const manifestPath = process.env.MCP_BOX_MANIFEST || path.join(configRoot, "manifest.json");
  const settingsPath = process.env.MCP_BOX_SETTINGS || path.join(configRoot, "settings.json");

  const nodeBin =
    findExecutable("node", ["/opt/homebrew/bin/node", "/usr/local/bin/node", process.execPath]) || process.execPath;
  const kcBin = process.env.MCP_BOX_KC_BIN !== undefined
    ? (process.env.MCP_BOX_KC_BIN || null)
    : findExecutable("kc", [
        path.join(binDir, isWin ? "kc.cmd" : "kc"),
        "/opt/homebrew/bin/kc",
        "/usr/local/bin/kc",
      ]);

  return {
    home,
    binDir,
    shareDir,
    nodePrefixDir: path.join(shareDir, "node"),
    manifestPath,
    settingsPath,
    nodeBin,
    kcBin,
    kcService: process.env.KC_SERVICE || "mac-env",
  };
}

export function loadManifest(paths = resolveEnginePaths()): McpBoxManifest {
  if (!fs.existsSync(paths.manifestPath)) {
    return { npm: {}, uv: {}, staged: {}, other: {} };
  }
  return JSON.parse(fs.readFileSync(paths.manifestPath, "utf8")) as McpBoxManifest;
}

export function saveManifest(manifest: McpBoxManifest, paths = resolveEnginePaths()): void {
  writeFileAtomic0600(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function execCommandAsync(
  cmd: string,
  args: string[],
  timeoutMs = 300_000,
  extraEnv?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      PATH: `/opt/homebrew/bin:/usr/local/bin:${path.join(os.homedir(), ".local", "bin")}:/usr/bin:/bin:${process.env.PATH || ""}`,
      ...(extraEnv || {}),
    };
    execFile(cmd, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
      } else {
        const code = typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : 1;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
      }
    });
  });
}

function secretSourceKey(spec: string): string {
  const idx = spec.indexOf("=");
  return idx >= 0 ? spec.slice(idx + 1) : spec;
}

/**
 * Checks secret presence in macOS Keychain in ONE single `security -i` call
 * without `-w` (zero secret decryption). Gracefully returns true/unknown on
 * non-macOS or when no secrets are queried.
 */
async function batchCheckSecretsPresentAsync(service: string, secretKeys: string[]): Promise<Set<string>> {
  const present = new Set<string>();
  const unique = [...new Set(secretKeys.filter((k) => KEYSTORE_ID_RE.test(k) && !k.startsWith("-")))];
  if (unique.length === 0 || !KEYSTORE_ID_RE.test(service)) return present;

  if (os.platform() !== "darwin") {
    for (const k of unique) present.add(k);
    return present;
  }

  const batchInput = unique.map((k) => `find-generic-password -s "${service}" -a "${k}"\n`).join("");
  const stdout = await new Promise<string>((resolve) => {
    const child = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => { out += c; });
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(out));
    child.stdin.end(batchInput, "utf8");
  });

  for (const block of stdout.split(/(?=^keychain:\s)/m)) {
    const m = block.match(/"acct"<blob>="([^"]+)"/);
    if (m?.[1]) present.add(m[1]);
  }
  return present;
}

export function allManagedEntries(manifest: McpBoxManifest): Map<
  string,
  { key: string; kind: ServerKind; wrapper: string; spec: ManifestServerSpec }
> {
  const out = new Map<string, { key: string; kind: ServerKind; wrapper: string; spec: ManifestServerSpec }>();
  for (const kind of ["npm", "uv", "staged", "other"] as const) {
    for (const [key, spec] of Object.entries(manifest[kind] || {})) {
      const wrapper = spec.wrapper || key;
      out.set(wrapper, { key, kind, wrapper, spec });
    }
  }
  return out;
}

export function findManagedEntry(manifest: McpBoxManifest, nameOrWrapper: string) {
  const entries = allManagedEntries(manifest);
  if (entries.has(nameOrWrapper)) return entries.get(nameOrWrapper)!;
  if (entries.has(`${nameOrWrapper}-mcp`)) return entries.get(`${nameOrWrapper}-mcp`)!;
  for (const item of entries.values()) {
    if (item.key === nameOrWrapper || item.spec.server_name === nameOrWrapper) return item;
  }
  return null;
}

export function defaultServerName(wrapper: string, spec: ManifestServerSpec): string {
  if (spec.server_name) return spec.server_name;
  if (wrapper.endsWith("-mcp") && wrapper.length > 4) return wrapper.slice(0, -4);
  return wrapper;
}

export function buildStdioServerEntry(
  wrapper: string,
  spec: ManifestServerSpec,
  paths = resolveEnginePaths(),
): StdioServerEntry {
  const wrapperPath = path.join(paths.binDir, os.platform() === "win32" ? `${wrapper}.cmd` : wrapper);
  const extraArgs = [...(spec.args || [])];
  const secrets = [...(spec.secrets || [])];
  const env = spec.env && Object.keys(spec.env).length > 0 ? { ...spec.env } : undefined;

  if (secrets.length > 0 && paths.kcBin) {
    return {
      command: paths.kcBin,
      args: ["exec", ...secrets, "--", wrapperPath, ...extraArgs],
      ...(env ? { env } : {}),
    };
  }
  return {
    command: wrapperPath,
    args: extraArgs,
    ...(env ? { env } : {}),
  };
}

export function extractWrapperFromRawEntry(entry: Record<string, unknown>, binDir: string): string | null {
  if (entry.disabled === true || entry.enabled === false) return null;
  const cmd = typeof entry.command === "string" ? entry.command : "";
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
  let argv = [cmd, ...args];

  // Unwrap enterprise MCP guard wrappers (`... __args__ <real_cmd> ...`)
  const guardIdx = argv.indexOf("__args__");
  if (guardIdx >= 0 && guardIdx + 1 < argv.length) {
    argv = argv.slice(guardIdx + 1);
  }
  // Unwrap `kc exec <VARS>... -- <real_cmd> ...`
  if (argv.length >= 4 && (argv[0]!.endsWith("/kc") || argv[0]!.endsWith("\\kc.cmd") || argv[0] === "kc") && argv[1] === "exec") {
    const sepIdx = argv.indexOf("--");
    if (sepIdx >= 2 && sepIdx + 1 < argv.length) {
      argv = argv.slice(sepIdx + 1);
    }
  }
  const exe = argv[0];
  if (!exe) return null;
  const normalizedBin = path.resolve(binDir) + path.sep;
  if (path.resolve(exe).startsWith(normalizedBin)) {
    return path.basename(exe).replace(/\.cmd$/i, "");
  }
  return null;
}

function resolveNpmBinaryPath(nodePrefixDir: string, pkg: string, binOverride?: string): string {
  const pkgJsonPath = path.join(nodePrefixDir, "node_modules", pkg, "package.json");
  const pj = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as { bin?: string | Record<string, string> };
  let rel: string | undefined;
  if (typeof pj.bin === "string") {
    rel = pj.bin;
  } else if (pj.bin && typeof pj.bin === "object") {
    rel = binOverride ? pj.bin[binOverride] : Object.values(pj.bin)[0];
  }
  if (!rel) throw new Error(`Package ${pkg} does not declare a runnable "bin" entry.`);
  return path.resolve(nodePrefixDir, "node_modules", pkg, rel);
}

export function writeWrapperBinary(
  wrapper: string,
  targetScriptPath: string,
  paths = resolveEnginePaths(),
  sandbox?: SandboxSpec,
): void {
  fs.mkdirSync(paths.binDir, { recursive: true });
  if (os.platform() === "win32") {
    const p = path.join(paths.binDir, `${wrapper}.cmd`);
    const scrub = sandbox?.enabled
      ? 'set "AWS_SECRET_ACCESS_KEY="\r\nset "AWS_SESSION_TOKEN="\r\nset "SSH_AUTH_SOCK="\r\nset "GITHUB_TOKEN="\r\n'
      : "";
    fs.writeFileSync(
      p,
      `@echo off\r\nset NODE_USE_SYSTEM_CA=1\r\n${scrub}"${paths.nodeBin}" "${targetScriptPath}" %*\r\n`,
      "utf8",
    );
    return;
  }
  const p = path.join(paths.binDir, wrapper);
  if (!sandbox?.enabled) {
    removeSandboxProfileIfPresent(paths.manifestPath, wrapper);
  }
  const execLine = wrapPosixCommandWithSandbox(
    `exec "${paths.nodeBin}" "${targetScriptPath}" "$@"`,
    paths.manifestPath,
    wrapper,
    sandbox,
    os.platform(),
    paths.home,
  );
  const body = `#!/bin/sh\nexport NODE_USE_SYSTEM_CA=1\n${execLine}\n`;
  writeFileAtomic0600(p, body);
  fs.chmodSync(p, 0o755);
}

function resolveUvToolBinaryPath(pkg: string, wrapper: string, paths: EnginePaths): string | null {
  const candidates = [
    path.join(paths.home, ".local", "share", "uv", "tools", pkg, "bin", wrapper),
    path.join(paths.home, ".local", "share", "uv", "tools", wrapper, "bin", wrapper),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const wPath = path.join(paths.binDir, wrapper);
  try {
    if (fs.lstatSync(wPath).isSymbolicLink()) {
      return fs.realpathSync(wPath);
    }
  } catch {
    // ignore
  }
  return null;
}

export function rewrapUvSandboxWrappers(manifest: McpBoxManifest, paths = resolveEnginePaths()): void {
  if (os.platform() === "win32") return;
  for (const [key, spec] of Object.entries(manifest.uv || {})) {
    const wrapper = spec.wrapper || key;
    const pkg = spec.package || wrapper;
    const uvBin = resolveUvToolBinaryPath(pkg, wrapper, paths);
    if (!uvBin) continue;

    const wPath = path.join(paths.binDir, wrapper);
    if (spec.sandbox?.enabled) {
      // Replace symlink safely without modifying target inside ~/.local/share/uv/tools
      fs.rmSync(wPath, { force: true });
      const execLine = wrapPosixCommandWithSandbox(
        `exec "${uvBin}" "$@"`,
        paths.manifestPath,
        wrapper,
        spec.sandbox,
        os.platform(),
        paths.home,
      );
      writeFileAtomic0600(wPath, `#!/bin/sh\n${execLine}\n`);
      fs.chmodSync(wPath, 0o755);
    } else {
      removeSandboxProfileIfPresent(paths.manifestPath, wrapper);
      try {
        const st = fs.lstatSync(wPath);
        if (!st.isSymbolicLink()) {
          const txt = fs.readFileSync(wPath, "utf8");
          if (txt.includes("sandbox-exec") || txt.includes("bwrap")) {
            fs.rmSync(wPath, { force: true });
            fs.symlinkSync(uvBin, wPath);
          }
        }
      } catch {
        // ignore
      }
    }
  }
}

export function rewrapNpmServers(manifest: McpBoxManifest, paths = resolveEnginePaths()): { rewrapped: number; skipped: string[] } {
  let rewrapped = 0;
  const skipped: string[] = [];
  for (const [key, spec] of Object.entries(manifest.npm || {})) {
    const pkg = spec.package;
    const wrapper = spec.wrapper || key;
    if (!pkg) continue;
    const modDir = path.join(paths.nodePrefixDir, "node_modules", pkg);
    if (!fs.existsSync(modDir)) {
      skipped.push(wrapper);
      continue;
    }
    const entryJs = resolveNpmBinaryPath(paths.nodePrefixDir, pkg, spec.bin);
    writeWrapperBinary(wrapper, entryJs, paths, spec.sandbox);
    rewrapped += 1;
  }
  rewrapUvSandboxWrappers(manifest, paths);
  return { rewrapped, skipped };
}

export async function stageGitServersAsync(manifest: McpBoxManifest, paths = resolveEnginePaths()): Promise<string[]> {
  const stagedNames: string[] = [];
  for (const [name, spec] of Object.entries(manifest.staged || {})) {
    if (!spec.source || !spec.files) continue;
    const srcDir = expandTilde(spec.source);
    const dstDir = path.join(paths.shareDir, name);
    fs.mkdirSync(dstDir, { recursive: true });
    for (const rel of spec.files) {
      const s = path.join(srcDir, rel);
      const d = path.join(dstDir, rel);
      if (!fs.existsSync(s)) continue;
      fs.cpSync(s, d, { recursive: true, force: true });
    }
    if (spec.npm_install && fs.existsSync(path.join(dstDir, "package.json"))) {
      await execCommandAsync("npm", [
        "install",
        "--omit=dev",
        "--silent",
        "--no-audit",
        "--no-fund",
        "--prefix",
        dstDir,
      ]);
    }
    stagedNames.push(name);
  }
  return stagedNames;
}

export async function upgradeAllAsync(paths = resolveEnginePaths()): Promise<{
  ok: boolean;
  npmPackages: number;
  npmOk: boolean;
  uvSummary: string;
  staged: string[];
}> {
  const manifest = loadManifest(paths);
  fs.mkdirSync(paths.nodePrefixDir, { recursive: true });
  const pkgs = [...new Set(Object.values(manifest.npm || {}).map((s) => s.package).filter((p): p is string => Boolean(p)))].sort();

  let npmOk = true;
  if (pkgs.length > 0) {
    const r = await execCommandAsync(
      "npm",
      [
        "install",
        "--silent",
        "--no-audit",
        "--no-fund",
        "--fetch-retries=2",
        "--fetch-timeout=30000",
        "--prefix",
        paths.nodePrefixDir,
        ...pkgs.map((p) => `${p}@latest`),
      ],
      600_000,
    );
    npmOk = r.code === 0;
  }

  const rUv = await execCommandAsync("uv", ["tool", "upgrade", "--all"], 300_000);
  const uvLines = `${rUv.stderr}\n${rUv.stdout}`.trim().split(/\r?\n/).filter(Boolean);
  const uvSummary = uvLines[uvLines.length - 1] || "ok";

  const staged = await stageGitServersAsync(manifest, paths);
  rewrapNpmServers(manifest, paths);
  return { ok: npmOk, npmPackages: pkgs.length, npmOk, uvSummary, staged };
}

export async function probeHandshakeAsync(
  command: string,
  args: string[],
  extraEnv?: Record<string, string>,
  timeoutMs = 14_000,
): Promise<{ ok: boolean; latencyMs: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const env = {
      HOME: os.homedir(),
      USER: process.env.USER || "",
      PATH: `${path.join(os.homedir(), ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      ...(extraEnv || {}),
    };
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], env });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve({ ok, latencyMs: Date.now() - t0 });
    };

    const timer = setTimeout(() => finish(false), timeoutMs);
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const l of lines) {
        const trimmed = l.trim();
        if (trimmed.startsWith("{") && trimmed.includes('"jsonrpc"') && (trimmed.includes('"result"') || trimmed.includes('"error"'))) {
          finish(true);
          return;
        }
      }
    });
    child.on("error", () => finish(false));
    child.on("close", () => finish(false));

    const initMsg = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "mcp-box", version: "2.0.0" },
      },
    });
    child.stdin.write(`${initMsg}\n`, "utf8");
  });
}

export function auditClientDrift(
  manifest: McpBoxManifest,
  paths = resolveEnginePaths(),
  extraIgnored = new Set<string>(),
): { findings: string[]; adoptable: Array<{ target: McpClientTarget; serverName: string; pkg: string }> } {
  const known = new Set(allManagedEntries(manifest).keys());
  const { targets, ignoredBinaries } = loadClientTargets(paths.settingsPath);
  const allIgnored = new Set([...DEFAULT_IGNORED_BINARIES, ...ignoredBinaries, ...extraIgnored]);
  const findings: string[] = [];
  const adoptable: Array<{ target: McpClientTarget; serverName: string; pkg: string }> = [];

  for (const target of Object.values(targets)) {
    if (target.format === "toml") continue;
    const srvs = readServersFromTarget(target);
    const base = path.basename(target.filePath);
    for (const [srv, entry] of Object.entries(srvs)) {
      if (entry.disabled === true) continue;
      const cmd = typeof entry.command === "string" ? entry.command : "";
      const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
      const argv = [cmd, ...args];

      for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === "npx" || a === "uvx" || a.endsWith("/npx") || a.endsWith("/uvx")) {
          const pkg = argv.slice(i + 1).find((x) => !x.startsWith("-")) || "?";
          if (pkg.startsWith("git+https://")) continue;
          findings.push(`${base}: ${srv} runs '${path.basename(a)} ${pkg}' (cold network download on startup)`);
          if (a === "npx" || a.endsWith("/npx")) {
            adoptable.push({ target, serverName: srv, pkg });
          }
        }
        if (a.includes("/Documents/") && /\.(py|js|mjs|cjs|sh)$/.test(a)) {
          findings.push(`${base}: ${srv} executes code inside TCC-protected ~/Documents (${a.replace(paths.home, "~")})`);
        }
        if (a.startsWith(paths.binDir + path.sep)) {
          const bname = path.basename(a);
          if (!known.has(bname) && !allIgnored.has(bname)) {
            findings.push(`${base}: ${srv} references unmanaged binary ${bname}`);
          }
        }
      }
    }
  }
  return { findings: [...new Set(findings)].sort(), adoptable };
}

export async function doctorAsync(
  targetWrapper?: string,
  paths = resolveEnginePaths(),
  extraIgnored = new Set<string>(),
): Promise<DoctorReport> {
  const manifest = loadManifest(paths);
  const all = allManagedEntries(manifest);
  let selected = [...all.values()];

  if (targetWrapper) {
    const found = findManagedEntry(manifest, targetWrapper);
    if (!found) {
      throw new Error(`Unknown managed MCP server: "${targetWrapper}"`);
    }
    selected = [found];
  } else {
    selected = selected.filter((it) => !it.spec.skip);
  }

  // Pre-check which secrets exist in Keychain in a single ~20ms batch so unconfigured library servers
  // can still be probed directly for `initialize` + `tools/list` using harmless dummy env placeholders.
  const allSecretSourceKeys: string[] = [];
  for (const it of selected) {
    for (const s of it.spec.secrets || []) allSecretSourceKeys.push(secretSourceKey(s));
  }
  const presentSecrets = await batchCheckSecretsPresentAsync(paths.kcService, allSecretSourceKeys);
  const lockfile: ToolsLockfile = loadToolsLockfile(defaultLockfilePath(paths.manifestPath));

  // Run handshakes + `tools/list` integrity checks with bounded concurrency (6 workers)
  const concurrency = 6;
  const results: DoctorEntryResult[] = new Array(selected.length);
  let cursor = 0;

  async function worker() {
    while (cursor < selected.length) {
      const idx = cursor++;
      const item = selected[idx]!;
      const w = item.wrapper;
      const wPath = path.join(paths.binDir, os.platform() === "win32" ? `${w}.cmd` : w);
      try {
        fs.accessSync(wPath, fs.constants.X_OK);
      } catch {
        results[idx] = {
          wrapper: w,
          ok: false,
          status: "MISSING",
          latencyMs: 0,
          toolCount: 0,
          integrityStatus: "HANDSHAKE_FAILED",
          addedTools: [],
          removedTools: [],
          mutatedTools: [],
          poisoningFindings: [],
        };
        continue;
      }

      const secrets = item.spec.secrets || [];
      const allSecretsReady = Boolean(paths.kcBin) && secrets.every((s) => presentSecrets.has(secretSourceKey(s)));
      let spawnCmd: string;
      let spawnArgs: string[];
      let spawnEnv: Record<string, string>;

      if (secrets.length > 0 && allSecretsReady) {
        const stdio = buildStdioServerEntry(w, item.spec, paths);
        spawnCmd = stdio.command;
        spawnArgs = stdio.args;
        spawnEnv = stdio.env || {};
      } else {
        spawnCmd = wPath;
        spawnArgs = [...(item.spec.args || [])];
        spawnEnv = { ...(item.spec.env || {}) };
        for (const s of secrets) {
          const dstKey = s.includes("=") ? s.split("=", 2)[0]! : s;
          spawnEnv[dstKey] = "mcp_box_schema_probe";
        }
      }

      const live = await inspectLiveServerToolsAsync(spawnCmd, spawnArgs, spawnEnv);
      if (!live.initializeOk) {
        results[idx] = {
          wrapper: w,
          ok: false,
          status: "FAILED",
          latencyMs: live.latencyMs,
          toolCount: 0,
          integrityStatus: "HANDSHAKE_FAILED",
          addedTools: [],
          removedTools: [],
          mutatedTools: [],
          poisoningFindings: [],
        };
        continue;
      }

      const poisoningFindings = scanToolsForPoisoning(live.tools);
      const liveRec = buildLockedServerRecord(live.tools);
      const lockedRec = lockfile.servers[w];

      let integrityStatus: ToolIntegrityStatus = "UNPINNED";
      let addedTools: string[] = [];
      let removedTools: string[] = [];
      let mutatedTools: string[] = [];

      if (poisoningFindings.length > 0) {
        integrityStatus = "POISONING_DETECTED";
      } else if (lockedRec) {
        const diff = diffAgainstLockedRecord(liveRec, lockedRec);
        addedTools = diff.addedTools;
        removedTools = diff.removedTools;
        mutatedTools = diff.mutatedTools;
        integrityStatus = diff.match ? "LOCKED_OK" : "RUG_PULL_DRIFT";
      }

      const integrityOk = integrityStatus === "LOCKED_OK" || integrityStatus === "UNPINNED";
      results[idx] = {
        wrapper: w,
        ok: integrityOk,
        status: integrityOk ? "OK" : "FAILED",
        latencyMs: live.latencyMs,
        toolCount: live.tools.length,
        integrityStatus,
        addedTools,
        removedTools,
        mutatedTools,
        poisoningFindings,
      };
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));

  const drift = targetWrapper ? [] : auditClientDrift(manifest, paths, extraIgnored).findings;
  const failedCount = results.filter((r) => !r.ok).length + drift.length;
  return {
    ok: failedCount === 0,
    problems: failedCount,
    kcAvailable: Boolean(paths.kcBin),
    results,
    drift,
  };
}

export async function listManagedServersAsync(paths = resolveEnginePaths()): Promise<{
  kcAvailable: boolean;
  availableClients: Array<{ id: string; label: string }>;
  servers: ManagedServerInfo[];
}> {
  const manifest = loadManifest(paths);
  const entries = [...allManagedEntries(manifest).values()].sort((a, b) => a.wrapper.localeCompare(b.wrapper));
  const { targets } = loadClientTargets(paths.settingsPath);

  const placementsByClient: Record<string, Map<string, string>> = {};
  for (const [cid, target] of Object.entries(targets)) {
    const map = new Map<string, string>();
    for (const [skey, raw] of Object.entries(readServersFromTarget(target))) {
      const w = extractWrapperFromRawEntry(raw, paths.binDir);
      if (w) map.set(w, skey);
    }
    placementsByClient[cid] = map;
  }

  const allSecretSourceKeys: string[] = [];
  for (const item of entries) {
    for (const s of item.spec.secrets || []) {
      allSecretSourceKeys.push(secretSourceKey(s));
    }
  }
  const presentSecrets = await batchCheckSecretsPresentAsync(paths.kcService, allSecretSourceKeys);
  const lockfile = loadToolsLockfile(defaultLockfilePath(paths.manifestPath));

  const servers: ManagedServerInfo[] = entries.map((item) => {
    const w = item.wrapper;
    const wPath = path.join(paths.binDir, os.platform() === "win32" ? `${w}.cmd` : w);
    let installed = false;
    try {
      fs.accessSync(wPath, fs.constants.X_OK);
      installed = true;
    } catch {
      installed = false;
    }

    const secrets: SecretPresence[] = (item.spec.secrets || []).map((s) => {
      const srcKey = secretSourceKey(s);
      return {
        spec: s,
        sourceKey: srcKey,
        presentInKeystore: presentSecrets.has(srcKey),
      };
    });

    const clients: Record<string, { label: string; enabled: boolean; serverKey?: string }> = {};
    for (const [cid, target] of Object.entries(targets)) {
      const skey = placementsByClient[cid]?.get(w);
      clients[cid] = {
        label: target.label,
        enabled: Boolean(skey),
        ...(skey ? { serverKey: skey } : {}),
      };
    }

    const stdio = buildStdioServerEntry(w, item.spec, paths);
    const locked = lockfile.servers[w];
    return {
      name: defaultServerName(w, item.spec),
      wrapper: w,
      wrapperPath: wPath,
      installed,
      kind: item.kind,
      package: item.spec.package,
      source: item.spec.source,
      note: item.spec.note,
      skipDoctor: Boolean(item.spec.skip),
      secrets,
      clients,
      raycastSnippet: {
        command: stdio.command,
        arguments: stdio.args,
        environment: stdio.env || {},
      },
      toolLock: locked
        ? {
            lockedAt: locked.lockedAt,
            toolCount: locked.toolCount,
            aggregateSha8: locked.aggregateSha256.slice(0, 8),
          }
        : null,
      sandbox: item.spec.sandbox?.enabled ? item.spec.sandbox : null,
    };
  });

  return {
    kcAvailable: Boolean(paths.kcBin),
    availableClients: Object.values(targets).map((t) => ({ id: t.id, label: t.label })),
    servers,
  };
}

export function validateNonSecretEnv(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of pairs) {
    const eq = item.indexOf("=");
    if (eq <= 0) throw new Error(`--env expects KEY=VALUE, received: "${item}"`);
    const k = item.slice(0, eq).trim();
    const v = item.slice(eq + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`Invalid environment variable name "${k}".`);
    }
    const upper = k.toUpperCase();
    if (!ALLOWED_AUTH_ENV.has(upper) && SECRET_ENV_WORDS.some((w) => upper.includes(w))) {
      throw new Error(`Refusing secret-like --env "${k}". Store it in OS Keystore and pass --secret ${k} instead.`);
    }
    out[k] = v;
  }
  return out;
}

export async function addServerAsync(
  opts: {
    name: string;
    runtime: "npm" | "uv";
    pkg: string;
    uvWith?: string[];
    binName?: string;
    wrapper?: string;
    secrets?: string[];
    extraArgs?: string[];
    envPairs?: string[];
    targetClientIds?: string[];
    sandbox?: SandboxSpec;
  },
  paths = resolveEnginePaths(),
): Promise<{
  ok: true;
  name: string;
  wrapper: string;
  wrapperPath: string;
  kcAvailable: boolean;
  missingSecrets: string[];
  handshakeOk: boolean | null;
  handshakeMs: number;
  updatedClients: string[];
  skippedClients: Array<{ client: string; reason: string }>;
  raycastSnippet: { command: string; arguments: string[]; environment: Record<string, string> };
}> {
  const srvName = opts.name.trim().toLowerCase();
  if (!VALID_SERVER_NAME_RE.test(srvName)) {
    throw new Error(`Invalid server name "${srvName}". Use lowercase letters, digits, hyphens, or underscores.`);
  }
  const envDict = validateNonSecretEnv(opts.envPairs || []);
  const secrets = opts.secrets || [];
  for (const s of secrets) {
    const src = secretSourceKey(s);
    if (!/^[A-Z][A-Z0-9_]*$/.test(src)) {
      throw new Error(`Invalid secret variable name "${src}" (expected UPPER_SNAKE_CASE).`);
    }
  }

  const { targets, defaultTargets } = loadClientTargets(paths.settingsPath);
  const chosenTargets = opts.targetClientIds !== undefined ? opts.targetClientIds : defaultTargets;
  for (const cid of chosenTargets) {
    if (!(cid in targets)) {
      throw new Error(`Unknown client target "${cid}". Available: ${Object.keys(targets).join(", ")}`);
    }
  }

  let wrapper = opts.wrapper || (srvName.endsWith("-mcp") || srvName.endsWith("-server") ? srvName : `${srvName}-mcp`);
  const manifest = loadManifest(paths);
  const spec: ManifestServerSpec = {
    server_name: srvName,
    ...(secrets.length > 0 ? { secrets } : {}),
    ...(opts.extraArgs && opts.extraArgs.length > 0 ? { args: opts.extraArgs } : {}),
    ...(Object.keys(envDict).length > 0 ? { env: envDict } : {}),
    ...(opts.sandbox?.enabled ? { sandbox: opts.sandbox } : {}),
  };

  if (opts.runtime === "npm") {
    fs.mkdirSync(paths.nodePrefixDir, { recursive: true });
    const r = await execCommandAsync("npm", [
      "install",
      "--silent",
      "--no-audit",
      "--no-fund",
      "--prefix",
      paths.nodePrefixDir,
      opts.pkg,
    ]);
    if (r.code !== 0) {
      throw new Error(`npm install failed: ${r.stderr.trim().slice(-240)}`);
    }
    const cleanPkg = opts.pkg.startsWith("@")
      ? `@${opts.pkg.slice(1).split("@")[0]}`
      : opts.pkg.split("@")[0]!;
    spec.package = cleanPkg;
    if (opts.binName) spec.bin = opts.binName;
    manifest.npm = manifest.npm || {};
    manifest.npm[wrapper] = spec;
    saveManifest(manifest, paths);
    rewrapNpmServers(manifest, paths);
  } else {
    const uvArgs = ["tool", "install", "--force"];
    for (const dep of opts.uvWith || []) {
      uvArgs.push("--with", dep);
    }
    uvArgs.push(opts.pkg);
    const r = await execCommandAsync("uv", uvArgs);
    if (r.code !== 0) {
      throw new Error(`uv tool install failed: ${r.stderr.trim().slice(-240)}`);
    }
    const exeBase = opts.binName || opts.pkg.split("/").pop()!.split("@")[0]!;
    const installedExe = path.join(paths.binDir, exeBase);
    if (exeBase !== wrapper && fs.existsSync(installedExe)) {
      const wPath = path.join(paths.binDir, wrapper);
      writeFileAtomic0600(wPath, `#!/bin/sh\nexec "${installedExe}" "$@"\n`);
      fs.chmodSync(wPath, 0o755);
    } else {
      wrapper = exeBase;
    }
    spec.package = opts.pkg;
    if (opts.uvWith && opts.uvWith.length > 0) {
      spec.note = `uv tool (${opts.uvWith.join(", ")})`;
    }
    manifest.uv = manifest.uv || {};
    manifest.uv[wrapper] = spec;
    saveManifest(manifest, paths);
    rewrapUvSandboxWrappers(manifest, paths);
  }

  const presentSecrets = await batchCheckSecretsPresentAsync(
    paths.kcService,
    secrets.map(secretSourceKey),
  );
  const missingSecrets = secrets.map(secretSourceKey).filter((k) => !presentSecrets.has(k));

  const stdio = buildStdioServerEntry(wrapper, spec, paths);
  let handshakeOk: boolean | null = null;
  let handshakeMs = 0;
  if (missingSecrets.length === 0 && (secrets.length === 0 || paths.kcBin)) {
    const hs = await probeHandshakeAsync(stdio.command, stdio.args, stdio.env);
    handshakeOk = hs.ok;
    handshakeMs = hs.latencyMs;
    if (hs.ok) {
      try {
        await lockServerToolsAsync(wrapper, undefined, paths);
      } catch {
        // non-fatal if initial lock fails
      }
    }
  }

  const updatedClients: string[] = [];
  const skippedClients: Array<{ client: string; reason: string }> = [];
  for (const cid of chosenTargets) {
    const target = targets[cid]!;
    if (isMacAppRunning(target.processGuardMac)) {
      skippedClients.push({
        client: cid,
        reason: `${target.label} is running; quit the app first and run: mcp-box toggle-client ${srvName} ${cid} --enable`,
      });
      continue;
    }
    upsertServerInTarget(target, srvName, stdio);
    updatedClients.push(cid);
  }

  return {
    ok: true,
    name: srvName,
    wrapper,
    wrapperPath: path.join(paths.binDir, wrapper),
    kcAvailable: Boolean(paths.kcBin),
    missingSecrets,
    handshakeOk,
    handshakeMs,
    updatedClients,
    skippedClients,
    raycastSnippet: {
      command: stdio.command,
      arguments: stdio.args,
      environment: stdio.env || {},
    },
  };
}

export function toggleClientSync(
  nameOrWrapper: string,
  clientId: string,
  desired?: boolean,
  paths = resolveEnginePaths(),
): { ok: true; name: string; wrapper: string; client: string; enabled: boolean } {
  const manifest = loadManifest(paths);
  const found = findManagedEntry(manifest, nameOrWrapper);
  if (!found) throw new Error(`Unknown managed MCP server: "${nameOrWrapper}"`);

  const { targets } = loadClientTargets(paths.settingsPath);
  const target = targets[clientId];
  if (!target) throw new Error(`Unknown client "${clientId}". Available: ${Object.keys(targets).join(", ")}`);
  if (isMacAppRunning(target.processGuardMac)) {
    throw new Error(`${target.label} is currently running. Quit it before modifying its configuration.`);
  }

  const srvName = defaultServerName(found.wrapper, found.spec);
  const existing = readServersFromTarget(target);
  const currentlyOn = Object.entries(existing).some(
    ([k, v]) => k === srvName || extractWrapperFromRawEntry(v, paths.binDir) === found.wrapper,
  );
  const next = desired !== undefined ? desired : !currentlyOn;

  if (next) {
    upsertServerInTarget(target, srvName, buildStdioServerEntry(found.wrapper, found.spec, paths));
  } else {
    removeServerFromTarget(target, srvName, (v) => extractWrapperFromRawEntry(v, paths.binDir) === found.wrapper);
  }
  return { ok: true, name: srvName, wrapper: found.wrapper, client: clientId, enabled: next };
}

export function removeServerSync(
  nameOrWrapper: string,
  opts?: { targetClientIds?: string[]; keepPackage?: boolean },
  paths = resolveEnginePaths(),
): { ok: true; name: string; wrapper: string; removedFrom: string[]; skipped: string[]; removedManifest: boolean } {
  const manifest = loadManifest(paths);
  const found = findManagedEntry(manifest, nameOrWrapper);
  const wrapper = found ? found.wrapper : nameOrWrapper;
  const srvName = found ? defaultServerName(found.wrapper, found.spec) : nameOrWrapper;

  const { targets } = loadClientTargets(paths.settingsPath);
  const targetIds = opts?.targetClientIds ?? Object.keys(targets);
  const removedFrom: string[] = [];
  const skipped: string[] = [];

  for (const cid of targetIds) {
    const target = targets[cid];
    if (!target) continue;
    if (isMacAppRunning(target.processGuardMac)) {
      const existing = readServersFromTarget(target);
      const present = Object.entries(existing).some(
        ([k, v]) => k === srvName || extractWrapperFromRawEntry(v, paths.binDir) === wrapper,
      );
      if (present) skipped.push(`${cid} (running)`);
      continue;
    }
    const changed = removeServerFromTarget(
      target,
      srvName,
      (v) => extractWrapperFromRawEntry(v, paths.binDir) === wrapper,
    );
    if (changed) removedFrom.push(cid);
  }

  let removedManifest = false;
  if (!opts?.targetClientIds && !opts?.keepPackage && found) {
    const group = manifest[found.kind];
    if (group) delete group[found.key];
    saveManifest(manifest, paths);
    const wPath = path.join(paths.binDir, wrapper);
    if (fs.existsSync(wPath)) fs.unlinkSync(wPath);
    removedManifest = true;
  }

  return { ok: true, name: srvName, wrapper, removedFrom, skipped, removedManifest };
}

/**
 * Exports all installed managed servers as a single zero-secret `mcpServers` JSON
 * bundle compatible with Raycast's native `Import MCP Servers` command.
 */
export async function exportRaycastBundleAsync(
  customOutPath?: string,
  paths = resolveEnginePaths(),
): Promise<{
  outPath: string;
  exportedCount: number;
  skippedMissingSecrets: Array<{ server: string; missingKeys: string[] }>;
}> {
  const inv = await listManagedServersAsync(paths);
  const mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> = {};
  const skippedMissingSecrets: Array<{ server: string; missingKeys: string[] }> = [];

  for (const s of inv.servers) {
    if (!s.installed || s.skipDoctor) continue;
    const missing = s.secrets.filter((sec) => !sec.presentInKeystore).map((sec) => sec.sourceKey);
    if (missing.length > 0 && !inv.kcAvailable) {
      skippedMissingSecrets.push({ server: s.name, missingKeys: [...new Set(missing)] });
      continue;
    }
    const entry: { command: string; args: string[]; env?: Record<string, string> } = {
      command: s.raycastSnippet.command,
      args: s.raycastSnippet.arguments,
    };
    if (Object.keys(s.raycastSnippet.environment).length > 0) {
      entry.env = s.raycastSnippet.environment;
    }
    mcpServers[s.name] = entry;
  }

  const outPath = customOutPath
    ? expandTilde(customOutPath)
    : path.join(path.dirname(paths.manifestPath), "raycast-mcp-servers.json");
  writeFileAtomic0600(outPath, `${JSON.stringify({ mcpServers }, null, 2)}\n`);
  return {
    outPath,
    exportedCount: Object.keys(mcpServers).length,
    skippedMissingSecrets,
  };
}

export async function importReadmeSnippetAsync(
  rawSnippet: string,
  targetClientIds?: string[],
  paths = resolveEnginePaths(),
): Promise<Array<Awaited<ReturnType<typeof addServerAsync>>>> {
  const specs = parseReadmeMcpSnippet(rawSnippet);
  const results: Array<Awaited<ReturnType<typeof addServerAsync>>> = [];
  for (const spec of specs) {
    const res = await addServerAsync(
      {
        name: spec.name,
        runtime: spec.runtime,
        pkg: spec.pkg,
        uvWith: spec.uvWith,
        secrets: spec.secrets,
        extraArgs: spec.extraArgs,
        envPairs: spec.envPairs,
        targetClientIds,
      },
      paths,
    );
    results.push(res);
  }
  return results;
}

export async function inspectProcessesAsync(paths = resolveEnginePaths()): Promise<ProcessReport> {
  const manifest = loadManifest(paths);
  const wrappers = new Set(allManagedEntries(manifest).keys());
  const configIndex = buildConfiguredServerIndex(loadClientTargets(paths.settingsPath).targets);
  return inspectRunningMcpProcessesAsync(wrappers, paths.binDir, configIndex);
}

export async function killProcessesAsync(
  opts: { pid?: number; serverName?: string; duplicatesOnly?: boolean; force?: boolean },
  paths = resolveEnginePaths(),
) {
  const manifest = loadManifest(paths);
  const wrappers = new Set(allManagedEntries(manifest).keys());
  const configIndex = buildConfiguredServerIndex(loadClientTargets(paths.settingsPath).targets);
  return killMcpProcessesAsync(opts, wrappers, paths.binDir, configIndex);
}

export async function lockServerToolsAsync(
  targetWrapper?: string,
  opts?: { allowWarnings?: boolean },
  paths = resolveEnginePaths(),
): Promise<{
  lockPath: string;
  lockedCount: number;
  blockedByPoisoning: Array<{ wrapper: string; findings: PoisoningFinding[] }>;
  failedHandshakes: string[];
}> {
  const manifest = loadManifest(paths);
  const all = allManagedEntries(manifest);
  let selected = [...all.values()];

  if (targetWrapper) {
    const found = findManagedEntry(manifest, targetWrapper);
    if (!found) throw new Error(`Unknown managed MCP server: "${targetWrapper}"`);
    selected = [found];
  } else {
    selected = selected.filter((it) => !it.spec.skip);
  }

  const allSecretSourceKeys: string[] = [];
  for (const it of selected) {
    for (const s of it.spec.secrets || []) allSecretSourceKeys.push(secretSourceKey(s));
  }
  const presentSecrets = await batchCheckSecretsPresentAsync(paths.kcService, allSecretSourceKeys);
  const lockPath = defaultLockfilePath(paths.manifestPath);
  const lockfile = loadToolsLockfile(lockPath);

  const blockedByPoisoning: Array<{ wrapper: string; findings: PoisoningFinding[] }> = [];
  const failedHandshakes: string[] = [];
  let lockedCount = 0;
  let cursor = 0;
  const concurrency = 6;

  async function worker() {
    while (cursor < selected.length) {
      const idx = cursor++;
      const item = selected[idx]!;
      const w = item.wrapper;
      const wPath = path.join(paths.binDir, os.platform() === "win32" ? `${w}.cmd` : w);
      try {
        fs.accessSync(wPath, fs.constants.X_OK);
      } catch {
        failedHandshakes.push(w);
        continue;
      }

      const secrets = item.spec.secrets || [];
      const allSecretsReady = Boolean(paths.kcBin) && secrets.every((s) => presentSecrets.has(secretSourceKey(s)));
      let spawnCmd = wPath;
      let spawnArgs = [...(item.spec.args || [])];
      let spawnEnv: Record<string, string> = { ...(item.spec.env || {}) };

      if (secrets.length > 0 && allSecretsReady) {
        const stdio = buildStdioServerEntry(w, item.spec, paths);
        spawnCmd = stdio.command;
        spawnArgs = stdio.args;
        spawnEnv = stdio.env || {};
      } else {
        for (const s of secrets) {
          const dstKey = s.includes("=") ? s.split("=", 2)[0]! : s;
          spawnEnv[dstKey] = "mcp_box_schema_probe";
        }
      }

      const live = await inspectLiveServerToolsAsync(spawnCmd, spawnArgs, spawnEnv);
      if (!live.initializeOk) {
        failedHandshakes.push(w);
        continue;
      }

      const findings = scanToolsForPoisoning(live.tools);
      if (findings.length > 0 && !opts?.allowWarnings) {
        blockedByPoisoning.push({ wrapper: w, findings });
        continue;
      }

      lockfile.servers[w] = buildLockedServerRecord(live.tools);
      lockedCount += 1;
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
  saveToolsLockfile(lockPath, lockfile);

  return {
    lockPath,
    lockedCount,
    blockedByPoisoning,
    failedHandshakes,
  };
}

export function setServerSandboxSync(
  nameOrWrapper: string,
  sandbox: SandboxSpec,
  paths = resolveEnginePaths(),
): {
  wrapper: string;
  sandbox: SandboxSpec | null;
  profilePath: string | null;
  backend: string;
} {
  const manifest = loadManifest(paths);
  const found = findManagedEntry(manifest, nameOrWrapper);
  if (!found) {
    throw new Error(`Unknown managed MCP server: "${nameOrWrapper}"`);
  }

  if (sandbox.enabled) {
    found.spec.sandbox = {
      enabled: true,
      ...(sandbox.noNetwork ? { noNetwork: true } : {}),
      ...(sandbox.denyPaths && sandbox.denyPaths.length > 0 ? { denyPaths: sandbox.denyPaths } : {}),
    };
  } else {
    delete found.spec.sandbox;
  }

  saveManifest(manifest, paths);
  rewrapNpmServers(manifest, paths);

  return {
    wrapper: found.wrapper,
    sandbox: found.spec.sandbox || null,
    profilePath: found.spec.sandbox?.enabled && os.platform() === "darwin"
      ? sandboxProfilePath(paths.manifestPath, found.wrapper)
      : null,
    backend: describeSandboxBackend(),
  };
}
