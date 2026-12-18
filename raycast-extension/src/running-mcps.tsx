import {
  Action,
  ActionPanel,
  Alert,
  Color,
  Icon,
  List,
  Toast,
  confirmAlert,
  showToast,
} from "@raycast/api";
import { useCallback, useEffect, useState } from "react";
import { McpProcessInfo, ProcessReport, inspectProcessesAsync, killProcessesAsync } from "./core/engine";
import { getExtensionEnginePaths } from "./prefs";

function buildProcessDetailMarkdown(p: McpProcessInfo): string {
  const lines: string[] = [
    `## \`${p.logicalName}\``,
    `**Backend Binary:** \`${p.binaryName}\`  `,
    `**Resolved Target:** \`${p.targetDetail}\``,
  ];

  if (p.keystoreVars.length > 0) {
    lines.push(`**Keystore Secrets (RAM-only):** \`${p.keystoreVars.join("`, `")}\``);
  }

  lines.push(`\n### Instance Breakdown (${p.instanceCount} running)`);
  lines.push(`| Role | PID | Host App | Session PID | RAM | Uptime |`);
  lines.push(`|---|---|---|---|---|---|`);
  p.siblings.forEach((sib, idx) => {
    const marker = sib.pid === p.pid ? "**[Selected]**" : idx === 0 ? "Primary" : "Duplicate";
    const status = idx === 0 ? `${marker} (Keep)` : `${marker} (Extra)`;
    lines.push(
      `| ${status} | \`${sib.pid}\` | ${sib.hostApp} | \`#${sib.hostSessionPid}\` | \`${sib.rssMb.toFixed(1)} MB\` | \`${sib.elapsed}\` |`,
    );
  });

  if (p.isDuplicate) {
    lines.push(
      `\n> **Why are there ${p.instanceCount} instances?** Multiple MCP host apps (or multiple open session windows inside the same app) each spawn their own \`stdio\` process for \`${p.logicalName}\`. Terminating an idle session's extra instance immediately frees RAM without affecting other hosts.`,
    );
  }

  return lines.join("\n");
}

export function RunningMcpProcessesView() {
  const [report, setReport] = useState<ProcessReport | null>(null);
  const [filter, setFilter] = useState<string>("all");
  const [loading, setLoading] = useState<boolean>(true);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const paths = getExtensionEnginePaths();
      setReport(await inspectProcessesAsync(paths));
    } catch (e) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to inspect MCP processes",
        message: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const rows = (report?.processes ?? []).filter((p) => (filter === "duplicates" ? p.isDuplicate : true));

  async function handleKillOne(p: McpProcessInfo, force: boolean) {
    if (force) {
      const ok = await confirmAlert({
        title: `Force-kill ${p.logicalName} (PID ${p.pid})?`,
        message: `Sends SIGKILL to PID ${p.pid} (${p.targetDetail}) under ${p.hostApp} session #${p.hostSessionPid} (~${p.rssMb} MB RAM).`,
        primaryAction: { title: "Force Kill (SIGKILL)", style: Alert.ActionStyle.Destructive },
      });
      if (!ok) return;
    }
    try {
      const paths = getExtensionEnginePaths();
      await killProcessesAsync({ pid: p.pid, force }, paths);
      await showToast({
        style: Toast.Style.Success,
        title: `Terminated ${p.logicalName} (PID ${p.pid}, freed ~${p.rssMb} MB)`,
      });
      await reload();
    } catch (e) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Kill failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function handleKillAllForLogical(p: McpProcessInfo) {
    const ok = await confirmAlert({
      title: `Terminate all ${p.instanceCount} instance(s) of ${p.logicalName}?`,
      message: `Stops every running instance of ${p.logicalName} across all host apps.`,
      primaryAction: { title: `Terminate All ${p.logicalName}`, style: Alert.ActionStyle.Destructive },
    });
    if (!ok) return;
    try {
      const paths = getExtensionEnginePaths();
      const res = await killProcessesAsync({ serverName: p.logicalName }, paths);
      await showToast({
        style: Toast.Style.Success,
        title: `Terminated ${res.killed.length} instance(s) of ${p.logicalName}`,
      });
      await reload();
    } catch (e) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Kill failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function handleKillDuplicates() {
    if (!report || report.duplicateGroups === 0) return;
    const ok = await confirmAlert({
      title: "Terminate extra duplicate MCP instances?",
      message: `Keeps 1 primary instance per logical MCP server and terminates ${report.processes.length - new Set(report.processes.map((x) => x.logicalName)).size} extra duplicate process(es) (~${report.reclaimableDuplicateMb} MB reclaimable).`,
      primaryAction: { title: "Terminate Extra Duplicates", style: Alert.ActionStyle.Destructive },
    });
    if (!ok) return;
    try {
      const paths = getExtensionEnginePaths();
      const res = await killProcessesAsync({ duplicatesOnly: true }, paths);
      await showToast({
        style: Toast.Style.Success,
        title: `Terminated ${res.killed.length} duplicate MCP process(es)`,
      });
      await reload();
    } catch (e) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Duplicate cleanup failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const sectionSubtitle = report
    ? `${report.totalProcesses} procs · ${report.totalRssMb} MB total` +
      (report.duplicateGroups > 0
        ? ` · ${report.duplicateGroups} duplicate MCPs (~${report.reclaimableDuplicateMb} MB extra)`
        : "")
    : undefined;

  return (
    <List
      isLoading={loading}
      isShowingDetail
      searchBarPlaceholder="Filter by logical MCP name, endpoint host, binary, or app..."
      searchBarAccessory={
        <List.Dropdown tooltip="Filter Processes" value={filter} onChange={setFilter}>
          <List.Dropdown.Item title="All Running MCP Processes" value="all" />
          <List.Dropdown.Item title="Exact Logical Duplicates Only" value="duplicates" />
        </List.Dropdown>
      }
    >
      <List.Section title="Active MCP Processes" subtitle={sectionSubtitle}>
        {rows.map((p) => (
          <List.Item
            key={p.pid}
            icon={{
              source: p.isDuplicate ? Icon.ExclamationMark : Icon.MemoryChip,
              tintColor: p.isDuplicate ? Color.Orange : Color.Green,
            }}
            title={p.logicalName}
            subtitle={`${p.hostApp} #${p.hostSessionPid}`}
            keywords={[p.logicalName, p.binaryName, p.targetDetail, p.hostApp, String(p.pid), ...p.keystoreVars]}
            accessories={[
              ...(p.isDuplicate ? [{ tag: { value: `${p.instanceCount}x`, color: Color.Orange } }] : []),
              { tag: { value: `${p.rssMb.toFixed(1)} MB`, color: p.rssMb > 120 ? Color.Red : Color.Blue } },
            ]}
            detail={
              <List.Item.Detail
                markdown={buildProcessDetailMarkdown(p)}
                metadata={
                  <List.Item.Detail.Metadata>
                    <List.Item.Detail.Metadata.Label title="Logical MCP" text={p.logicalName} />
                    <List.Item.Detail.Metadata.Label title="Backend Binary" text={p.binaryName} />
                    <List.Item.Detail.Metadata.Label title="Target / Endpoint" text={p.targetDetail} />
                    <List.Item.Detail.Metadata.Separator />
                    <List.Item.Detail.Metadata.Label title="Selected PID" text={String(p.pid)} />
                    <List.Item.Detail.Metadata.Label title="Host App & Session" text={`${p.hostApp} (PID #${p.hostSessionPid})`} />
                    <List.Item.Detail.Metadata.Label title="Memory / CPU" text={`${p.rssMb.toFixed(1)} MB · ${p.cpuPercent.toFixed(1)}% CPU`} />
                    <List.Item.Detail.Metadata.Label title="Uptime" text={p.elapsed} />
                  </List.Item.Detail.Metadata>
                }
              />
            }
            actions={
              <ActionPanel>
                <Action
                  title={`Terminate This Instance (PID ${p.pid})`}
                  icon={Icon.Stop}
                  onAction={() => void handleKillOne(p, false)}
                />
                {p.instanceCount > 1 && (
                  <Action
                    title={`Terminate All ${p.instanceCount} Instances of ${p.logicalName}`}
                    icon={Icon.StopFilled}
                    style={Action.Style.Destructive}
                    shortcut={{ modifiers: ["cmd"], key: "backspace" }}
                    onAction={() => void handleKillAllForLogical(p)}
                  />
                )}
                <Action
                  title="Force Kill This Instance (SIGKILL)"
                  icon={Icon.XMarkCircleFilled}
                  style={Action.Style.Destructive}
                  shortcut={{ modifiers: ["ctrl"], key: "x" }}
                  onAction={() => void handleKillOne(p, true)}
                />
                {report && report.duplicateGroups > 0 && (
                  <Action
                    title={`Terminate All Extra Duplicates (~${report.reclaimableDuplicateMb} MB)`}
                    icon={Icon.Trash}
                    style={Action.Style.Destructive}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "x" }}
                    onAction={() => void handleKillDuplicates()}
                  />
                )}
                <Action
                  title="Refresh Process List"
                  icon={Icon.ArrowClockwise}
                  shortcut={{ modifiers: ["cmd"], key: "r" }}
                  onAction={() => void reload()}
                />
              </ActionPanel>
            }
          />
        ))}
      </List.Section>
    </List>
  );
}

export default function Command() {
  return <RunningMcpProcessesView />;
}
