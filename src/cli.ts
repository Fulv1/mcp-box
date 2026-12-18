import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { upsertServerInTarget } from "./core/clients.js";
import {
  addServerAsync,
  auditClientDrift,
  buildStdioServerEntry,
  doctorAsync,
  exportRaycastBundleAsync,
  importReadmeSnippetAsync,
  inspectProcessesAsync,
  killProcessesAsync,
  listManagedServersAsync,
  loadManifest,
  lockServerToolsAsync,
  removeServerSync,
  resolveEnginePaths,
  rewrapNpmServers,
  saveManifest,
  setServerSandboxSync,
  toggleClientSync,
  upgradeAllAsync,
} from "./core/engine.js";

export const MCP_BOX_VERSION = "2.3.0";

const HELP_TEXT = `mcp-box ${MCP_BOX_VERSION} - Local MCP package manager, parallel health doctor & client configurator

Commands:
  mcp-box list [--json]                  List managed MCP servers, tool-lock, sandbox & active clients
  mcp-box add <name> [options] [--json]  Install npm/uv MCP server, pin tool schemas & sync clients
  mcp-box paste [--file <p>] [--to ...]  Import npx/uvx server(s) from a pasted README JSON/JSONC snippet
  mcp-box export-raycast [--out <path>]  Generate zero-secret bundle for Raycast 'Import MCP Servers'
  mcp-box lock [name] [--allow-warnings] Pin SHA-256 tool schemas into tools.lock.json (anti-rug-pull)
  mcp-box sandbox <enable|disable> <srv> [--no-network] [--deny-path <p>]
                                         Wrap server in zero-Docker OS sandbox (blocks ~/.ssh, ~/.aws...)
  mcp-box ps [--duplicates] [--json]     Inspect live MCP processes, exact logical target, RAM & duplicates
  mcp-box kill <name|--pid N|--duplicates> [--force]
                                         Terminate running MCP server process(es) or duplicate instances
  mcp-box remove <name> [options]        Remove server from clients, wrapper dir & manifest
  mcp-box toggle-client <name> <client>  Enable or disable an existing managed server in one client
  mcp-box rewrap                         Regenerate wrapper executables from manifest.json (offline)
  mcp-box upgrade [--json]               Upgrade npm & uv packages, re-stage git sources & rewrap
  mcp-box doctor [name] [--json]         Parallel JSON-RPC handshakes + Rug-Pull/Poisoning + drift audit
  mcp-box audit [--json]                 Flag cold npx/uvx or ~/Documents paths in client configs
  mcp-box adopt                          Install npx packages flagged by audit & rewrite configs
  mcp-box version                        Print mcp-box version
  mcp-box help                           Show this help message

Options for 'mcp-box add <name>':
  --npm <pkg> | --uv <pkg>               Package to install (into local share prefix or uv tools)
  --with <dep>                           Extra dependency for --uv (repeatable, e.g. --with "mcp<2")
  --bin <bin>                            Binary name inside package when multiple binaries exist
  --wrapper <w>                          Wrapper filename in ~/.local/bin (default: <name>-mcp)
  --secret <VAR|DST=SRC>                 Secret injected in RAM via 'kc exec' (repeatable)
  --arg <val>                            Extra CLI argument passed to the server (repeatable)
  --env <KEY=VAL>                        Non-secret environment variable (repeatable)
  --sandbox                              Enable zero-Docker native OS sandbox (blocks ~/.ssh, ~/.aws...)
  --no-network                           With --sandbox: block outbound/inbound IP sockets (offline tools)
  --to <clients>                         Comma-separated client IDs (or 'none')
  --no-prompt                            Skip interactive 'kc set' prompt if a secret is missing
`;

function readStdinText(): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c: string) => { buf += c; });
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", reject);
  });
}

function parseAddFlags(rest: string[]) {
  const name = rest[0];
  if (!name || name.startsWith("-")) {
    throw new Error("Usage: mcp-box add <name> (--npm <pkg> | --uv <pkg>) [options]");
  }
  let runtime: "npm" | "uv" | null = null;
  let pkg = "";
  const uvWith: string[] = [];
  let binName: string | undefined;
  let wrapper: string | undefined;
  const secrets: string[] = [];
  const extraArgs: string[] = [];
  const envPairs: string[] = [];
  let targetClientIds: string[] | undefined;
  let noPrompt = false;
  let sandboxEnabled = false;
  let noNetwork = false;

  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    const next = () => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`Missing value after ${a}`);
      return v;
    };
    if (a === "--npm") {
      runtime = "npm";
      pkg = next();
    } else if (a === "--uv") {
      runtime = "uv";
      pkg = next();
    } else if (a === "--with") {
      uvWith.push(next());
    } else if (a === "--bin") {
      binName = next();
    } else if (a === "--wrapper") {
      wrapper = next();
    } else if (a === "--secret") {
      secrets.push(next());
    } else if (a === "--arg") {
      extraArgs.push(next());
    } else if (a === "--env") {
      envPairs.push(next());
    } else if (a === "--to") {
      const raw = next();
      targetClientIds = raw === "none" ? [] : raw.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--no-prompt") {
      noPrompt = true;
    } else if (a === "--sandbox") {
      sandboxEnabled = true;
    } else if (a === "--no-network") {
      sandboxEnabled = true;
      noNetwork = true;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!runtime || !pkg) {
    throw new Error("Specify either --npm <package> or --uv <package>.");
  }
  const sandbox = sandboxEnabled ? { enabled: true, ...(noNetwork ? { noNetwork: true } : {}) } : undefined;
  return { name, runtime, pkg, uvWith, binName, wrapper, secrets, extraArgs, envPairs, targetClientIds, noPrompt, sandbox };
}

export async function runCli(argv = process.argv.slice(2)): Promise<number> {
  const asJson = argv.includes("--json");
  const args = argv.filter((a) => a !== "--json");
  const cmd = args[0] || "list";
  const rest = args.slice(1);
  const paths = resolveEnginePaths();

  try {
    if (cmd === "help" || cmd === "-h" || cmd === "--help") {
      process.stdout.write(HELP_TEXT);
      return 0;
    }
    if (cmd === "version" || cmd === "-v" || cmd === "--version") {
      console.log(MCP_BOX_VERSION);
      return 0;
    }

    if (cmd === "list") {
      const data = await listManagedServersAsync(paths);
      if (asJson) {
        console.log(JSON.stringify(data));
        return 0;
      }
      for (const s of data.servers) {
        const active = Object.entries(s.clients)
          .filter(([, st]) => st.enabled)
          .map(([cid]) => cid)
          .join(",") || "-";
        const uniqSec = [...new Map(s.secrets.map((x) => [x.sourceKey, x])).values()];
        const secStr = uniqSec.map((x) => `${x.sourceKey}:${x.presentInKeystore ? "ok" : "MISSING"}`).join(",") || "-";
        const srcDesc = s.package || s.source || s.note || "";
        console.log(`${s.kind.padEnd(7)} ${s.wrapper.padEnd(26)} [${active.padEnd(24)}] kc:${secStr.padEnd(24)} ${srcDesc}`);
      }
      return 0;
    }

    if (cmd === "paste" || (cmd === "add" && rest.includes("--paste"))) {
      const fileIdx = rest.indexOf("--file");
      const toIdx = rest.indexOf("--to");
      const targetClientIds =
        toIdx >= 0 && rest[toIdx + 1]
          ? rest[toIdx + 1] === "none"
            ? []
            : rest[toIdx + 1]!.split(",").map((s) => s.trim()).filter(Boolean)
          : undefined;

      let rawSnippet = "";
      if (fileIdx >= 0 && rest[fileIdx + 1]) {
        rawSnippet = fs.readFileSync(rest[fileIdx + 1]!, "utf8");
      } else if (!process.stdin.isTTY) {
        rawSnippet = await readStdinText();
      } else if (process.platform === "darwin") {
        const pb = spawnSync("/usr/bin/pbpaste", { encoding: "utf8" });
        rawSnippet = pb.stdout || "";
      } else {
        throw new Error("Pipe a JSON snippet over stdin or pass --file <path>.");
      }

      const imported = await importReadmeSnippetAsync(rawSnippet, targetClientIds, paths);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, imported }));
      } else {
        for (const r of imported) {
          console.log(`  imported ${r.name} (${r.wrapper}) -> enabled in: ${r.updatedClients.join(", ") || "manifest only"}`);
          if (r.missingSecrets.length > 0) {
            console.log(`    store required secret(s) in Keychain: kc set ${r.missingSecrets[0]} --mcp-only`);
          }
        }
      }
      return 0;
    }

    if (cmd === "export-raycast") {
      const outIdx = rest.indexOf("--out");
      const customOut = outIdx >= 0 ? rest[outIdx + 1] : undefined;
      const res = await exportRaycastBundleAsync(customOut, paths);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, ...res }));
      } else {
        console.log(`Exported ${res.exportedCount} MCP server(s) to ${res.outPath}`);
        console.log(`Next step in Raycast: run 'Import MCP Servers' and select ${res.outPath}`);
      }
      return 0;
    }

    if (cmd === "ps") {
      const dupOnly = rest.includes("--duplicates");
      const rep = await inspectProcessesAsync(paths);
      const rows = dupOnly ? rep.processes.filter((p) => p.isDuplicate) : rep.processes;
      if (asJson) {
        console.log(JSON.stringify({ ...rep, processes: rows }));
        return 0;
      }
      console.log(
        `MCP Processes: ${rep.totalProcesses} active (${rep.totalRssMb} MB total` +
          (rep.duplicateGroups > 0 ? `, ${rep.duplicateGroups} duplicate group(s) = ~${rep.reclaimableDuplicateMb} MB extra` : "") +
          ")",
      );
      if (rows.length === 0) {
        console.log("  no matching MCP processes running");
        return 0;
      }
      console.log(
        `${"PID".padStart(7)}  ${"LOGICAL MCP".padEnd(24)} ${"TARGET / BACKEND".padEnd(32)} ${"HOST (#SESSION)".padEnd(20)} ${"RAM".padStart(8)}  STATUS`,
      );
      console.log("-".repeat(108));
      for (const p of rows) {
        const dupBadge = p.isDuplicate ? `DUPLICATE (${p.instanceCount}x)` : "ok";
        const hostCol = `${p.hostApp} (#${p.hostSessionPid})`.slice(0, 20);
        const tgtCol = p.targetDetail.slice(0, 32);
        console.log(
          `${String(p.pid).padStart(7)}  ${p.logicalName.slice(0, 24).padEnd(24)} ${tgtCol.padEnd(32)} ${hostCol.padEnd(20)} ${(p.rssMb.toFixed(1) + " MB").padStart(8)}  ${dupBadge}`,
        );
      }
      return 0;
    }

    if (cmd === "sandbox") {
      const sub = rest[0];
      const srv = rest[1];
      if (!sub || !srv || (sub !== "enable" && sub !== "disable")) {
        throw new Error("Usage: mcp-box sandbox <enable|disable> <serverName> [--no-network] [--deny-path <path>]");
      }
      const noNetwork = rest.includes("--no-network");
      const denyPaths: string[] = [];
      for (let i = 2; i < rest.length; i++) {
        if (rest[i] === "--deny-path" && rest[i + 1]) {
          denyPaths.push(rest[++i]!);
        }
      }
      const res = setServerSandboxSync(
        srv,
        { enabled: sub === "enable", noNetwork, denyPaths },
        paths,
      );
      if (asJson) {
        console.log(JSON.stringify({ ok: true, ...res }));
      } else if (res.sandbox?.enabled) {
        console.log(
          `  sandbox ENABLED for ${res.wrapper} via ${res.backend}` +
            (res.sandbox.noNetwork ? " [offline: IP network blocked]" : "") +
            (res.profilePath ? ` -> ${res.profilePath}` : ""),
        );
      } else {
        console.log(`  sandbox DISABLED for ${res.wrapper}`);
      }
      return 0;
    }

    if (cmd === "lock") {
      const allowWarnings = rest.includes("--allow-warnings");
      const target = rest.find((a) => !a.startsWith("-"));
      const res = await lockServerToolsAsync(target, { allowWarnings }, paths);
      if (asJson) {
        console.log(JSON.stringify({ ok: res.blockedByPoisoning.length === 0, ...res }));
      } else {
        console.log(`Pinned tool schemas for ${res.lockedCount} server(s) in ${res.lockPath}`);
        for (const b of res.blockedByPoisoning) {
          console.log(`  BLOCKED (poisoning suspect) ${b.wrapper}:`);
          for (const f of b.findings) {
            console.log(`    - [${f.severity.toUpperCase()}] tool '${f.toolName}' (${f.field}): ${f.summary}`);
          }
        }
        if (res.failedHandshakes.length > 0) {
          console.log(`  skipped unreachable: ${res.failedHandshakes.join(", ")}`);
        }
      }
      return res.blockedByPoisoning.length === 0 ? 0 : 1;
    }

    if (cmd === "kill") {
      const force = rest.includes("--force") || rest.includes("-9");
      const duplicatesOnly = rest.includes("--duplicates");
      const pidIdx = rest.indexOf("--pid");
      const pid = pidIdx >= 0 && rest[pidIdx + 1] ? Number(rest[pidIdx + 1]) : undefined;
      const serverName = !duplicatesOnly && pid === undefined ? rest.find((a) => !a.startsWith("-")) : undefined;
      if (!duplicatesOnly && pid === undefined && !serverName) {
        throw new Error("Usage: mcp-box kill <serverName | --pid <N> | --duplicates> [--force]");
      }
      const res = await killProcessesAsync({ pid, serverName, duplicatesOnly, force }, paths);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, ...res }));
      } else {
        for (const k of res.killed) {
          console.log(`  terminated PID ${k.pid} (${k.logicalName} under ${k.hostApp}, ~${k.rssMb} MB)`);
        }
        if (res.killed.length === 0) console.log("  no matching MCP processes to terminate");
      }
      return 0;
    }

    if (cmd === "rewrap") {
      const res = rewrapNpmServers(loadManifest(paths), paths);
      for (const sk of res.skipped) {
        console.log(`  skip ${sk}: package not installed (run: mcp-box upgrade)`);
      }
      console.log(`rewrapped ${res.rewrapped} npm wrappers`);
      return 0;
    }

    if (cmd === "upgrade") {
      if (!asJson) console.log(`Upgrading managed npm & uv MCP packages into ${paths.shareDir}...`);
      const res = await upgradeAllAsync(paths);
      if (asJson) {
        console.log(JSON.stringify(res));
      } else {
        console.log(`  npm (${res.npmPackages} packages): ${res.npmOk ? "ok" : "FAILED"}`);
        console.log(`  uv: ${res.uvSummary}`);
        if (res.staged.length > 0) console.log(`  staged: ${res.staged.join(", ")}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === "audit") {
      const { findings } = auditClientDrift(loadManifest(paths), paths);
      if (asJson) {
        console.log(JSON.stringify({ ok: findings.length === 0, driftCount: findings.length, findings }));
      } else {
        for (const f of findings) console.log(`  DRIFT ${f}`);
        console.log(findings.length === 0 ? "no drift" : `${findings.length} drift item(s): run 'mcp-box adopt' for npx ones`);
      }
      return findings.length === 0 ? 0 : 1;
    }

    if (cmd === "adopt") {
      const manifest = loadManifest(paths);
      const { adoptable } = auditClientDrift(manifest, paths);
      if (adoptable.length === 0) {
        console.log("nothing to adopt");
        return 0;
      }
      for (const item of adoptable) {
        const cleanPkg = item.pkg.startsWith("@")
          ? `@${item.pkg.slice(1).split("@")[0]}`
          : item.pkg.split("@")[0]!;
        const wrapper = `${cleanPkg.split("/").pop()!.replace(/^server-/, "").replace(/^mcp-/, "")}-mcp`;
        manifest.npm = manifest.npm || {};
        manifest.npm[wrapper] = manifest.npm[wrapper] || { package: cleanPkg };
        console.log(`  adopt ${item.serverName}: ${cleanPkg} -> ${wrapper}`);
      }
      saveManifest(manifest, paths);
      await upgradeAllAsync(paths);
      for (const item of adoptable) {
        const cleanPkg = item.pkg.startsWith("@")
          ? `@${item.pkg.slice(1).split("@")[0]}`
          : item.pkg.split("@")[0]!;
        const wrapper = `${cleanPkg.split("/").pop()!.replace(/^server-/, "").replace(/^mcp-/, "")}-mcp`;
        const spec = manifest.npm?.[wrapper] || { package: cleanPkg };
        upsertServerInTarget(item.target, item.serverName, buildStdioServerEntry(wrapper, spec, paths));
        console.log(`  rewrote ${item.serverName} in ${path.basename(item.target.filePath)}`);
      }
      return 0;
    }

    if (cmd === "doctor" || cmd === "verify") {
      const rep = await doctorAsync(rest[0], paths);
      if (asJson) {
        console.log(JSON.stringify(rep));
      } else {
        for (const r of rep.results) {
          const sec = (r.latencyMs / 1000).toFixed(1).padStart(4);
          let lockBadge = `${r.toolCount} tools (unpinned)`;
          if (r.integrityStatus === "LOCKED_OK") lockBadge = `LOCKED (${r.toolCount} tools)`;
          else if (r.integrityStatus === "RUG_PULL_DRIFT") {
            const delta = [
              ...r.mutatedTools.map((t) => `~${t}`),
              ...r.addedTools.map((t) => `+${t}`),
              ...r.removedTools.map((t) => `-${t}`),
            ].join(", ");
            lockBadge = `RUG-PULL DRIFT [${delta}]`;
          } else if (r.integrityStatus === "POISONING_DETECTED") {
            lockBadge = `POISONING SUSPECT [${r.poisoningFindings.map((f) => f.toolName).join(", ")}]`;
          } else if (r.integrityStatus === "HANDSHAKE_FAILED") {
            lockBadge = "unreachable";
          }
          console.log(`  ${r.ok ? "ok     " : "FAILED "} ${r.wrapper.padEnd(28)} ${sec}s  ${lockBadge}`);
        }
        for (const d of rep.drift) console.log(`  DRIFT ${d}`);
        if (!rest[0]) console.log(rep.ok ? "all good" : `${rep.problems} problem(s)`);
      }
      return rep.ok ? 0 : 1;
    }

    if (cmd === "add") {
      const parsed = parseAddFlags(rest);
      if (!asJson && !parsed.noPrompt && process.stdin.isTTY && paths.kcBin && parsed.secrets.length > 0) {
        for (const s of parsed.secrets) {
          const src = s.includes("=") ? s.split("=", 2)[1]! : s;
          const check = spawnSync("/usr/bin/security", ["find-generic-password", "-s", paths.kcService, "-a", src], { stdio: "ignore" });
          if (check.status !== 0) {
            spawnSync(paths.kcBin, ["set", src, "--mcp-only"], { stdio: "inherit" });
          }
        }
      }
      const res = await addServerAsync(parsed, paths);
      if (asJson) {
        console.log(JSON.stringify(res));
      } else {
        console.log(`  installed ${res.wrapper} -> ${res.wrapperPath}`);
        if (res.handshakeOk !== null) {
          console.log(`  handshake: ${res.handshakeOk ? "OK" : "FAILED"} (${res.handshakeMs} ms)`);
        }
        if (res.missingSecrets.length > 0) {
          console.log(`  missing secrets in Keystore: ${res.missingSecrets.join(", ")}`);
        }
        if (res.updatedClients.length > 0) {
          console.log(`  enabled in: ${res.updatedClients.join(", ")}`);
        }
        for (const sk of res.skippedClients) {
          console.log(`  skipped ${sk.client}: ${sk.reason}`);
        }
        console.log(`  Raycast MCP -> Command: ${res.raycastSnippet.command} | Arguments: ${JSON.stringify(res.raycastSnippet.arguments)}`);
      }
      return 0;
    }

    if (cmd === "toggle-client") {
      const srv = rest[0];
      const cid = rest[1];
      if (!srv || !cid) throw new Error("Usage: mcp-box toggle-client <name> <client> [--enable|--disable]");
      const enableFlag = rest.includes("--enable") ? true : rest.includes("--disable") ? false : undefined;
      const res = toggleClientSync(srv, cid, enableFlag, paths);
      if (asJson) {
        console.log(JSON.stringify(res));
      } else {
        console.log(`  ${res.name} (${res.wrapper}): ${res.enabled ? "enabled" : "disabled"} in ${res.client}`);
      }
      return 0;
    }

    if (cmd === "remove" || cmd === "rm") {
      const srv = rest.find((a) => !a.startsWith("-"));
      if (!srv) throw new Error("Usage: mcp-box remove <name> [--to <clients>] [--keep-package]");
      const toIdx = rest.indexOf("--to");
      const targetClientIds =
        toIdx >= 0 && rest[toIdx + 1]
          ? rest[toIdx + 1]!.split(",").map((s) => s.trim()).filter(Boolean)
          : undefined;
      const keepPackage = rest.includes("--keep-package");
      const res = removeServerSync(srv, { targetClientIds, keepPackage }, paths);
      if (asJson) {
        console.log(JSON.stringify(res));
      } else {
        console.log(`  removed ${res.name} from: ${res.removedFrom.join(", ") || "no active clients"}`);
        if (res.removedManifest) console.log(`  removed wrapper and manifest entry (Keystore secrets kept intact)`);
      }
      return 0;
    }

    process.stderr.write(`mcp-box: unknown command '${cmd}'. Run 'mcp-box help' for usage.\n`);
    return 2;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (asJson) {
      console.log(JSON.stringify({ ok: false, error: msg }));
    } else {
      process.stderr.write(`mcp-box: ${msg}\n`);
    }
    return 1;
  }
}

const isMain = (() => {
  try {
    const entry = process.argv[1];
    return Boolean(entry && fs.realpathSync(entry).endsWith(path.join("dist", "cli.js")));
  } catch {
    return false;
  }
})();

if (isMain) {
  runCli().then((code) => process.exit(code));
}
