import { Action, ActionPanel, Detail, Icon, Toast, showToast } from "@raycast/api";
import { useCallback, useEffect, useState } from "react";
import { DoctorReport, doctorAsync, upgradeAllAsync } from "./core/engine";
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

  const lines: string[] = ["# MCP Box Parallel Doctor & Drift Audit"];
  if (error) {
    lines.push(`\n> **Error:** ${error}`);
  } else if (!report) {
    lines.push("\nRunning parallel JSON-RPC `initialize` handshakes against all managed wrappers...");
  } else {
    lines.push(
      report.ok
        ? `\n**All ${report.results.length} checked wrappers passed handshake with zero config drift.**`
        : `\n**${report.problems} issue(s) detected across wrappers or client configs.**`,
    );
    lines.push("\n| Wrapper | Status | Latency |");
    lines.push("|---|---|---|");
    for (const r of report.results) {
      lines.push(`| \`${r.wrapper}\` | ${r.ok ? "OK" : `**${r.status}**`} | \`${r.latencyMs} ms\` |`);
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
          <Action title="Re-run Parallel Doctor" icon={Icon.Heartbeat} onAction={() => void runCheck()} />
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
