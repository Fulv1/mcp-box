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
        title: `Force-kill ${p.serverName} (PID ${p.pid})?`,
        message: `Sends SIGKILL to PID ${p.pid} spawned by ${p.hostApp} (~${p.rssMb} MB RAM).`,
        primaryAction: { title: "Force Kill (SIGKILL)", style: Alert.ActionStyle.Destructive },
      });
      if (!ok) return;
    }
    try {
      const paths = getExtensionEnginePaths();
      await killProcessesAsync({ pid: p.pid, force }, paths);
      await showToast({
        style: Toast.Style.Success,
        title: `Terminated ${p.serverName} (PID ${p.pid}, freed ~${p.rssMb} MB)`,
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
      title: `Terminate extra duplicate MCP instances?`,
      message: `Keeps the primary instance of each server and terminates extra duplicate processes (~${report.reclaimableDuplicateMb} MB reclaimable).`,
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
      (report.duplicateGroups > 0 ? ` · ${report.duplicateGroups} duplicate group(s) (~${report.reclaimableDuplicateMb} MB extra)` : "")
    : undefined;

  return (
    <List
      isLoading={loading}
      searchBarPlaceholder="Filter running MCP servers or host apps..."
      searchBarAccessory={
        <List.Dropdown tooltip="Filter Processes" value={filter} onChange={setFilter}>
          <List.Dropdown.Item title="All Running MCP Processes" value="all" />
          <List.Dropdown.Item title="Multi-Host Duplicates Only" value="duplicates" />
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
            title={p.serverName}
            subtitle={`Host: ${p.hostApp} · PID ${p.pid} · up ${p.elapsed}`}
            keywords={[p.hostApp, String(p.pid), p.serverName]}
            accessories={[
              ...(p.isDuplicate ? [{ tag: { value: `DUPLICATE ${p.instanceCount}x`, color: Color.Orange } }] : []),
              { tag: { value: `${p.rssMb.toFixed(1)} MB`, color: p.rssMb > 150 ? Color.Red : Color.Blue } },
              { text: `${p.cpuPercent.toFixed(1)}% CPU` },
            ]}
            actions={
              <ActionPanel>
                <Action
                  title="Terminate Process (SIGTERM)"
                  icon={Icon.Stop}
                  onAction={() => void handleKillOne(p, false)}
                />
                <Action
                  title="Force Kill Process (SIGKILL)"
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
