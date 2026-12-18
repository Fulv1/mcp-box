import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseTomlMcpServers, removeTomlMcpServer, upsertTomlMcpServer } from "../dist/core/toml.js";
import { readServersFromTarget, removeServerFromTarget, upsertServerInTarget } from "../dist/core/clients.js";
import {
  auditClientDrift,
  buildStdioServerEntry,
  doctorAsync,
  exportRaycastBundleAsync,
  extractWrapperFromRawEntry,
  listManagedServersAsync,
  parseReadmeMcpSnippet,
  removeServerSync,
  toggleClientSync,
  validateNonSecretEnv,
} from "../dist/core/engine.js";
import { analyzeMcpProcessesFromPs } from "../dist/core/processes.js";

test("TOML MCP parser and surgical writer preserve comments and unrelated tables", () => {
  const initial = `# Global preferences
theme = "dark"

[mcp_servers.keep-me]
command = "/usr/local/bin/keep"
args = ["--stdio"]

[shell_environment_policy]
inherit = "core"
`;
  const updated = upsertTomlMcpServer(initial, "whois", {
    command: "/Users/dev/.local/bin/whois-mcp",
    args: ["--fast"],
    env: { MODE: "ro" },
    startup_timeout_sec: 60,
  });

  assert.ok(updated.includes("# Global preferences"));
  assert.ok(updated.includes("[shell_environment_policy]"));

  const parsed = parseTomlMcpServers(updated);
  assert.equal(parsed["keep-me"].command, "/usr/local/bin/keep");
  assert.equal(parsed["whois"].command, "/Users/dev/.local/bin/whois-mcp");
  assert.deepEqual(parsed["whois"].args, ["--fast"]);
  assert.deepEqual(parsed["whois"].env, { MODE: "ro" });
  assert.equal(parsed["whois"].startup_timeout_sec, 60);

  const removed = removeTomlMcpServer(updated, "whois");
  const parsed2 = parseTomlMcpServers(removed);
  assert.equal(parsed2["whois"], undefined);
  assert.equal(parsed2["keep-me"].command, "/usr/local/bin/keep");
});

test("JSON, VS Code JSON ('servers'), and TOML client formats round-trip cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpbox-clients-"));
  try {
    const cursorTarget = { id: "cursor", label: "Cursor", filePath: path.join(tmpDir, "cursor.json"), format: "json" };
    const vscodeTarget = { id: "vscode", label: "VS Code", filePath: path.join(tmpDir, "vscode.json"), format: "vscode_json" };
    const tomlTarget = { id: "cli", label: "CLI TOML", filePath: path.join(tmpDir, "config.toml"), format: "toml" };

    const entry = { command: "/opt/bin/demo-mcp", args: ["--flag"], env: { LOG_LEVEL: "info" } };
    for (const t of [cursorTarget, vscodeTarget, tomlTarget]) {
      upsertServerInTarget(t, "demo", entry);
      const readBack = readServersFromTarget(t);
      assert.equal(readBack.demo.command, "/opt/bin/demo-mcp");
    }

    // VS Code format uses top-level "servers" + type: "stdio"
    const rawVscode = JSON.parse(fs.readFileSync(vscodeTarget.filePath, "utf8"));
    assert.equal(rawVscode.servers.demo.type, "stdio");

    for (const t of [cursorTarget, vscodeTarget, tomlTarget]) {
      assert.equal(removeServerFromTarget(t, "demo"), true);
      assert.equal(readServersFromTarget(t).demo, undefined);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("extractWrapperFromRawEntry unwraps both kc exec and guard wrappers", () => {
  const binDir = "/Users/dev/.local/bin";
  assert.equal(
    extractWrapperFromRawEntry({ command: "/Users/dev/.local/bin/whois-mcp", args: [] }, binDir),
    "whois-mcp",
  );
  assert.equal(
    extractWrapperFromRawEntry(
      { command: "/Users/dev/.local/bin/kc", args: ["exec", "SHODAN_API_KEY", "--", "/Users/dev/.local/bin/shodan-mcp"] },
      binDir,
    ),
    "shodan-mcp",
  );
  assert.equal(
    extractWrapperFromRawEntry(
      {
        command: "/usr/local/bin/guard/mcp_guard",
        args: ["/cfg.json", "shodan", "__args__", "/Users/dev/.local/bin/kc", "exec", "K", "--", "/Users/dev/.local/bin/shodan-mcp"],
      },
      binDir,
    ),
    "shodan-mcp",
  );
  assert.equal(
    extractWrapperFromRawEntry({ command: "/Users/dev/.local/bin/whois-mcp", args: [], disabled: true }, binDir),
    null,
  );
});

test("validateNonSecretEnv blocks secret-like keys and accepts regular config flags", () => {
  assert.deepEqual(validateNonSecretEnv(["LOG_LEVEL=warn", "NODE_TLS_REJECT_UNAUTHORIZED=0"]), {
    LOG_LEVEL: "warn",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
  });
  assert.throws(() => validateNonSecretEnv(["SHODAN_API_KEY=abc"]), /Refusing secret-like --env/);
  assert.throws(() => validateNonSecretEnv(["DB_PASSWORD=xyz"]), /Refusing secret-like --env/);
  assert.throws(() => validateNonSecretEnv(["BADPAIR"]), /expects KEY=VALUE/);
});

test("buildStdioServerEntry works standalone without kc and wraps with kc exec when available", () => {
  const basePaths = {
    home: "/Users/dev",
    binDir: "/Users/dev/.local/bin",
    shareDir: "/Users/dev/.local/share/mcp-servers",
    nodePrefixDir: "/Users/dev/.local/share/mcp-servers/node",
    manifestPath: "/tmp/m.json",
    settingsPath: "/tmp/s.json",
    nodeBin: process.execPath,
    kcBin: null,
    kcService: "mac-env",
  };
  const standalone = buildStdioServerEntry("shodan-mcp", { secrets: ["SHODAN_API_KEY"] }, basePaths);
  assert.equal(standalone.command, "/Users/dev/.local/bin/shodan-mcp");

  const withKc = buildStdioServerEntry(
    "shodan-mcp",
    { secrets: ["SHODAN_API_KEY"] },
    { ...basePaths, kcBin: "/Users/dev/.local/bin/kc" },
  );
  assert.equal(withKc.command, "/Users/dev/.local/bin/kc");
  assert.deepEqual(withKc.args, ["exec", "SHODAN_API_KEY", "--", "/Users/dev/.local/bin/shodan-mcp"]);
});

test("auditClientDrift flags cold npx, uvx, ~/Documents paths, and unmanaged binaries", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpbox-drift-"));
  try {
    const binDir = path.join(tmpDir, "bin");
    const cfgFile = path.join(tmpDir, "cursor.json");
    const settingsPath = path.join(tmpDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        clients: { cursor: { label: "Cursor", filePath: cfgFile, format: "json" } },
      }),
    );
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        mcpServers: {
          slowNpx: { command: "npx", args: ["-y", "@example/mcp-slow"] },
          tccBlocked: { command: "node", args: ["/Users/dev/Documents/GitHub/my-mcp/index.js"] },
          orphanBin: { command: path.join(binDir, "mystery-mcp"), args: [] },
        },
      }),
    );
    const paths = {
      home: "/Users/dev",
      binDir,
      shareDir: tmpDir,
      nodePrefixDir: tmpDir,
      manifestPath: path.join(tmpDir, "manifest.json"),
      settingsPath,
      nodeBin: process.execPath,
      kcBin: null,
      kcService: "mac-env",
    };
    const { findings, adoptable } = auditClientDrift({ npm: {} }, paths);
    assert.equal(findings.length, 3);
    assert.equal(adoptable.length, 1);
    assert.equal(adoptable[0].pkg, "@example/mcp-slow");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parallel doctorAsync verifies live JSON-RPC initialize against synthetic local wrappers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpbox-doc-"));
  try {
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const mockSrv = path.join(binDir, "echo-mcp");
    fs.writeFileSync(
      mockSrv,
      `#!${process.execPath}
process.stdin.once("data", () => {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "echo", version: "1.0" } } }) + "\\n");
});
`,
      { mode: 0o755 },
    );

    const manifestPath = path.join(tmpDir, "manifest.json");
    const settingsPath = path.join(tmpDir, "settings.json");
    fs.writeFileSync(manifestPath, JSON.stringify({ npm: { "echo-mcp": { package: "echo-mcp" } } }));
    fs.writeFileSync(settingsPath, JSON.stringify({ clients: {} }));

    const paths = {
      home: tmpDir,
      binDir,
      shareDir: tmpDir,
      nodePrefixDir: tmpDir,
      manifestPath,
      settingsPath,
      nodeBin: process.execPath,
      kcBin: null,
      kcService: "mac-env",
    };
    const rep = await doctorAsync(undefined, paths);
    assert.equal(rep.ok, true);
    assert.equal(rep.results.length, 1);
    assert.equal(rep.results[0].status, "OK");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("toggleClientSync and removeServerSync manage placements across JSON and TOML hosts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpbox-toggle-"));
  try {
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const wFile = path.join(binDir, "demo-mcp");
    fs.writeFileSync(wFile, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const manifestPath = path.join(tmpDir, "manifest.json");
    const settingsPath = path.join(tmpDir, "settings.json");
    fs.writeFileSync(manifestPath, JSON.stringify({ npm: { "demo-mcp": { package: "demo-mcp" } } }));
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        clients: {
          cursor: { label: "Cursor", filePath: path.join(tmpDir, "cursor.json"), format: "json" },
          cli: { label: "CLI TOML", filePath: path.join(tmpDir, "config.toml"), format: "toml" },
        },
      }),
    );

    const paths = {
      home: tmpDir,
      binDir,
      shareDir: tmpDir,
      nodePrefixDir: tmpDir,
      manifestPath,
      settingsPath,
      nodeBin: process.execPath,
      kcBin: null,
      kcService: "mac-env",
    };

    toggleClientSync("demo-mcp", "cursor", true, paths);
    toggleClientSync("demo-mcp", "cli", true, paths);

    const inv = await listManagedServersAsync(paths);
    assert.equal(inv.servers[0].clients.cursor.enabled, true);
    assert.equal(inv.servers[0].clients.cli.enabled, true);

    removeServerSync("demo-mcp", undefined, paths);
    assert.equal(fs.existsSync(wFile), false);
    const invAfter = await listManagedServersAsync(paths);
    assert.equal(invAfter.servers.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("multi-line TOML arrays in mcp_servers parse cleanly without data loss", () => {
  const raw = `
[mcp_servers.multi]
command = "/usr/local/bin/kc"
args = [
  "exec",
  "API_KEY",
  "--",
  "/usr/local/bin/my-mcp",
]
`;
  const parsed = parseTomlMcpServers(raw);
  assert.deepEqual(parsed.multi.args, ["exec", "API_KEY", "--", "/usr/local/bin/my-mcp"]);
});

test("doctorAsync reports MISSING cleanly when wrapper binary does not exist on disk", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpbox-miss-"));
  try {
    const manifestPath = path.join(tmpDir, "manifest.json");
    const settingsPath = path.join(tmpDir, "settings.json");
    fs.writeFileSync(manifestPath, JSON.stringify({ npm: { "ghost-mcp": { package: "ghost-mcp" } } }));
    fs.writeFileSync(settingsPath, JSON.stringify({ clients: {} }));
    const paths = {
      home: tmpDir,
      binDir: path.join(tmpDir, "bin"),
      shareDir: tmpDir,
      nodePrefixDir: tmpDir,
      manifestPath,
      settingsPath,
      nodeBin: process.execPath,
      kcBin: null,
      kcService: "mac-env",
    };
    const rep = await doctorAsync("ghost-mcp", paths);
    assert.equal(rep.ok, false);
    assert.equal(rep.results[0].status, "MISSING");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("probeHandshakeAsync rejects noisy stdout banners that exit without valid JSON-RPC response", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpbox-noisy-"));
  try {
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const noisySrv = path.join(binDir, "noisy-mcp");
    fs.writeFileSync(
      noisySrv,
      `#!${process.execPath}
process.stdout.write("Starting server banner...\\n");
process.exit(1);
`,
      { mode: 0o755 },
    );
    const manifestPath = path.join(tmpDir, "manifest.json");
    const settingsPath = path.join(tmpDir, "settings.json");
    fs.writeFileSync(manifestPath, JSON.stringify({ npm: { "noisy-mcp": { package: "noisy-mcp" } } }));
    fs.writeFileSync(settingsPath, JSON.stringify({ clients: {} }));
    const paths = {
      home: tmpDir,
      binDir,
      shareDir: tmpDir,
      nodePrefixDir: tmpDir,
      manifestPath,
      settingsPath,
      nodeBin: process.execPath,
      kcBin: null,
      kcService: "mac-env",
    };
    const rep = await doctorAsync("noisy-mcp", paths);
    assert.equal(rep.ok, false);
    assert.equal(rep.results[0].status, "FAILED");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseReadmeMcpSnippet handles fenced JSONC, npx/uvx args, and promotes secret env keys to Keychain", () => {
  const readmeSnippet = `\`\`\`json
  {
    // Copied straight from a GitHub README
    "mcpServers": {
      "shodan": {
        "command": "npx",
        "args": ["-y", "@burtthecoder/mcp-shodan", "--timeout", "10"],
        "env": {
          "SHODAN_API_KEY": "paste-your-key-here",
          "LOG_LEVEL": "warn",
        },
      },
      "pandoc": {
        "command": "uvx",
        "args": ["--with", "mcp<2", "mcp-pandoc"],
      },
    },
  }
  \`\`\``;

  const specs = parseReadmeMcpSnippet(readmeSnippet);
  assert.equal(specs.length, 2);

  assert.equal(specs[0].name, "shodan");
  assert.equal(specs[0].runtime, "npm");
  assert.equal(specs[0].pkg, "@burtthecoder/mcp-shodan");
  assert.deepEqual(specs[0].extraArgs, ["--timeout", "10"]);
  assert.deepEqual(specs[0].secrets, ["SHODAN_API_KEY"]);
  assert.deepEqual(specs[0].envPairs, ["LOG_LEVEL=warn"]);

  assert.equal(specs[1].name, "pandoc");
  assert.equal(specs[1].runtime, "uv");
  assert.equal(specs[1].pkg, "mcp-pandoc");
  assert.deepEqual(specs[1].uvWith, ["mcp<2"]);

  // Also accepts bare unwrapped `"key": { ... }` README fragments
  const bare = parseReadmeMcpSnippet(`"whois": { "command": "npx", "args": ["-y", "@bharathvaj/whois-mcp"] },`);
  assert.equal(bare[0].name, "whois");
  assert.equal(bare[0].pkg, "@bharathvaj/whois-mcp");
});

test("exportRaycastBundleAsync writes a 0600 zero-secret mcpServers JSON bundle", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpbox-exp-"));
  try {
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "whois-mcp"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "shodan-mcp"), "#!/bin/sh\n", { mode: 0o755 });

    const manifestPath = path.join(tmpDir, "manifest.json");
    const settingsPath = path.join(tmpDir, "settings.json");
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        npm: {
          "whois-mcp": { package: "@bharathvaj/whois-mcp" },
          "shodan-mcp": { package: "@burtthecoder/mcp-shodan", secrets: ["SHODAN_API_KEY"] },
        },
      }),
    );
    fs.writeFileSync(settingsPath, JSON.stringify({ clients: {} }));

    const outPath = path.join(tmpDir, "raycast-bundle.json");
    const paths = {
      home: tmpDir,
      binDir,
      shareDir: tmpDir,
      nodePrefixDir: tmpDir,
      manifestPath,
      settingsPath,
      nodeBin: process.execPath,
      kcBin: "/usr/local/bin/kc",
      kcService: "nonexistent-kc-svc",
    };

    const res = await exportRaycastBundleAsync(outPath, paths);
    assert.equal(res.exportedCount, 2);
    assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
    const doc = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(doc.mcpServers.whois.command, path.join(binDir, "whois-mcp"));
    assert.equal(doc.mcpServers.shodan.command, "/usr/local/bin/kc");
    assert.deepEqual(doc.mcpServers.shodan.args, ["exec", "SHODAN_API_KEY", "--", path.join(binDir, "shodan-mcp")]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("analyzeMcpProcessesFromPs detects parent host apps, multi-host duplicates, and hides raw command args", () => {
  const fakePs = [
    "  100     1 120000  1.2 02:10:00 /Applications/Cursor.app/Contents/MacOS/Cursor",
    "  200     1 150000  2.0 01:05:00 /Applications/Windsurf.app/Contents/MacOS/Windsurf",
    "  301   100   2048  0.0 02:09:50 /bin/sh /Users/dev/.local/bin/shodan-mcp",
    "  302   301  61440  0.4 02:09:50 /opt/homebrew/bin/node /Users/dev/.local/share/mcp-servers/node/node_modules/@burtthecoder/mcp-shodan/dist/index.js --token=NEVER_LEAK",
    "  401   200  51200  0.1 01:04:50 /opt/homebrew/bin/node /Users/dev/.local/share/mcp-servers/node/node_modules/@burtthecoder/mcp-shodan/dist/index.js",
    "  501   100  40960  0.0 02:09:00 /Users/dev/.local/share/uv/tools/markitdown-mcp/bin/python /Users/dev/.local/bin/markitdown-mcp",
  ].join("\n");

  const rep = analyzeMcpProcessesFromPs(
    fakePs,
    new Set(["shodan-mcp", "markitdown-mcp"]),
    "/Users/dev/.local/bin",
  );
  assert.equal(rep.totalProcesses, 3);
  assert.equal(rep.duplicateGroups, 1);
  assert.equal(rep.reclaimableDuplicateMb, 50);

  const shodanRows = rep.processes.filter((p) => p.serverName === "shodan-mcp");
  assert.equal(shodanRows.length, 2);
  assert.equal(shodanRows[0].isDuplicate, true);
  assert.equal(shodanRows[0].hostApp, "Cursor");
  assert.equal(shodanRows[0].rssMb, 60);

  const serialized = JSON.stringify(rep);
  assert.ok(!serialized.includes("NEVER_LEAK"), "Raw command arguments must never appear in process report");
});
