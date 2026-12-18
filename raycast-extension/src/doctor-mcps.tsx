import { Action, ActionPanel, Detail, Icon, Toast, showToast } from "@raycast/api";
import { useCallback, useEffect, useState } from "react";
import { DoctorReport, doctorAsync, lockServerToolsAsync, upgradeAllAsync } from "./core/engine";
import { getExtensionEnginePaths } from "./prefs";

export default function Command() {
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const runCheck = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const paths = getExtensionEnginePaths();
      setReport(await doctorAsync(undefined, paths));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void runCheck();
  }, [runCheck]);

  async function handleLockAll() {
    setLoading(true);
    const toast = await showToast({ style: Toast.Style.Animated, title: "Pinning tool schemas into tools.lock.json..." });
    try {
      const paths = getExtensionEnginePaths();
      const res = await lockServerToolsAsync(undefined, undefined, paths);
      toast.style = res.blockedByPoisoning.length === 0 ? Toast.Style.Success : Toast.Style.Failure;
      toast.title =
        res.blockedByPoisoning.length === 0
          ? `Pinned ${res.lockedCount} server(s) in tools.lock.json`
          : `Blocked ${res.blockedByPoisoning.length} suspect server(s)`;
      await runCheck();
    } catch (e) {
      toast.style = Toast.Style.Failure;
      toast.title = "Lockfile update failed";
      toast.message = e instanceof Error ? e.message : String(e);
      setLoading(false);
    }
  }

  async function handleUpgrade() {
    setLoading(true);
    const toast = await showToast({ style: Toast.Style.Animated, title: "Upgrading managed MCP servers..." });
    try {
      const paths = getExtensionEnginePaths();
      const res = await upgradeAllAsync(paths);
      toast.style = res.ok ? Toast.Style.Success : Toast.Style.Failure;
      toast.title = res.ok ? `Upgraded ${res.npmPackages} npm packages & uv tools` : "Upgrade completed with warnings";
      await runCheck();
    } catch (e) {
      toast.style = Toast.Style.Failure;
      toast.title = "Upgrade failed";
      toast.message = e instanceof Error ? e.message : String(e);
      setLoading(false);
    }
  }

  const lines: string[] = ["# MCP Box Parallel Doctor, Tool Lockfile & Drift Audit"];
  if (error) {
    lines.push(`\n> **Error:** ${error}`);
  } else if (!report) {
    lines.push("\nRunning parallel JSON-RPC `initialize` + `tools/list` integrity checks against all managed wrappers...");
  } else {
    const unpinnedCount = report.results.filter((r) => r.integrityStatus === "UNPINNED").length;
    lines.push(
      report.ok
        ? `\n**All ${report.results.length} wrappers passed handshake & tool-poisoning checks with zero config drift.**` +
            (unpinnedCount > 0 ? ` _(${unpinnedCount} unpinned: press \`Cmd+L\` to lock baseline schemas)_` : "")
        : `\n**${report.problems} security, handshake, or drift issue(s) detected.**`,
    );
    lines.push("\n| Wrapper | Handshake | Tool Surface & Lockfile | Latency |");
    lines.push("|---|---|---|---|");
    for (const r of report.results) {
      let integrityCell = `Unpinned (${r.toolCount} tools)`;
      if (r.integrityStatus === "LOCKED_OK") {
        integrityCell = `Locked ✓ (${r.toolCount} tools)`;
      } else if (r.integrityStatus === "RUG_PULL_DRIFT") {
        const delta = [
          ...r.mutatedTools.map((t) => `~${t}`),
          ...r.addedTools.map((t) => `+${t}`),
          ...r.removedTools.map((t) => `-${t}`),
        ].join(", ");
        integrityCell = `**RUG-PULL DRIFT (${delta})**`;
      } else if (r.integrityStatus === "POISONING_DETECTED") {
        integrityCell = `**POISONING SUSPECT (${r.poisoningFindings.map((f) => f.toolName).join(", ")})**`;
      } else if (r.integrityStatus === "HANDSHAKE_FAILED") {
        integrityCell = `Unreachable`;
      }
      lines.push(`| \`${r.wrapper}\` | ${r.ok ? "OK" : `**${r.status}**`} | ${integrityCell} | \`${r.latencyMs} ms\` |`);
    }

    lines.push("\n## Drift Audit (`npx` / `uvx` / `~/Documents`)");
    if (report.drift.length === 0) {
      lines.push("No cold `npx`/`uvx` commands or TCC-restricted `~/Documents` paths detected.");
    } else {
      for (const d of report.drift) {
        lines.push(`- ${d}`);
      }
    }
  }

  return (
    <Detail
      isLoading={loading}
      markdown={lines.join("\n")}
      actions={
        <ActionPanel>
          <Action title="Re-run Parallel Doctor & Verify Lockfile" icon={Icon.Heartbeat} onAction={() => void runCheck()} />
          <Action
            title="Lock / Approve All Healthy Tool Schemas"
            icon={Icon.Lock}
            shortcut={{ modifiers: ["cmd"], key: "l" }}
            onAction={() => void handleLockAll()}
          />
          <Action
            title="Upgrade All MCP Packages"
            icon={Icon.ArrowUpCircle}
            shortcut={{ modifiers: ["cmd"], key: "u" }}
            onAction={() => void handleUpgrade()}
          />
        </ActionPanel>
      }
    />
  );
}
