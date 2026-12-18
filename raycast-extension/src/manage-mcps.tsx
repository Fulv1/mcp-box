import {
  Action,
  ActionPanel,
  Alert,
  Clipboard,
  Color,
  Icon,
  Keyboard,
  List,
  LocalStorage,
  Toast,
  confirmAlert,
  showInFinder,
  showToast,
} from "@raycast/api";
import { useCallback, useEffect, useState } from "react";
import { AddMcpForm } from "./add-mcp";
import {
  DoctorEntryResult,
  ManagedServerInfo,
  doctorAsync,
  exportRaycastBundleAsync,
  listManagedServersAsync,
  lockServerToolsAsync,
  removeServerSync,
  setServerSandboxSync,
  toggleClientSync,
  upgradeAllAsync,
} from "./core/engine";
import { PasteReadmeForm } from "./paste-mcp";
import { getExtensionEnginePaths, openKcCompanionOrDocs } from "./prefs";
import { RunningMcpProcessesView } from "./running-mcps";

const CACHE_KEY = "mcp-box-inventory-cache-v2";
const SHORTCUT_KEYS: Keyboard.KeyEquivalent[] = ["1", "2", "3", "4", "5"];

interface InventoryState {
  kcAvailable: boolean;
  availableClients: Array<{ id: string; label: string }>;
  servers: ManagedServerInfo[];
}

function statusIcon(s: ManagedServerInfo, probe?: DoctorEntryResult) {
  if (!s.installed) return { source: Icon.XMarkCircleFilled, tintColor: Color.Red };
  if (s.secrets.some((sec) => !sec.presentInKeystore)) return { source: Icon.ExclamationMark, tintColor: Color.Orange };
  if (probe && !probe.ok) return { source: Icon.XMarkCircleFilled, tintColor: Color.Red };
  return { source: Icon.CheckCircle, tintColor: Color.Green };
}

function buildDetailMarkdown(s: ManagedServerInfo, probe?: DoctorEntryResult): string {
  const lines: string[] = [`## \`${s.wrapper}\``];
  lines.push(`**Source:** \`${s.package || s.source || s.note || s.kind}\``);
  if (s.note && s.package) lines.push(`\n_${s.note}_`);
  if (probe) {
    lines.push(`\n### Live JSON-RPC Handshake`);
    lines.push(probe.ok ? `- **Status:** OK (\`${probe.latencyMs} ms\`)` : `- **Status:** FAILED`);
  }
  lines.push(`\n### Raycast MCP UI Snippet`);
  lines.push(`- **Command:** \`${s.raycastSnippet.command}\``);
  lines.push(`- **Arguments:** \`${JSON.stringify(s.raycastSnippet.arguments)}\``);
  if (Object.keys(s.raycastSnippet.environment).length > 0) {
    lines.push(`- **Environment:** \`${JSON.stringify(s.raycastSnippet.environment)}\``);
  }
  return lines.join("\n");
}

export default function Command() {
  const [inv, setInv] = useState<InventoryState | null>(null);
  const [filter, setFilter] = useState<string>("all");
  const [loading, setLoading] = useState<boolean>(true);
  const [probes, setProbes] = useState<Record<string, DoctorEntryResult>>({});

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const paths = getExtensionEnginePaths();
      const fresh = await listManagedServersAsync(paths);
      setInv(fresh);
      await LocalStorage.setItem(CACHE_KEY, JSON.stringify(fresh));
    } catch (e) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to load MCP inventory",
        message: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      const cached = await LocalStorage.getItem<string>(CACHE_KEY);
      if (cached && active) {
        try {
          setInv(JSON.parse(cached) as InventoryState);
        } catch {
          // ignore stale cache
        }
      }
      if (active) await reload();
    })();
    return () => {
      active = false;
    };
  }, [reload]);

  const servers = inv?.servers ?? [];
  const filtered = servers.filter((s) => {
    if (filter === "active") return Object.values(s.clients).some((c) => c.enabled);
    if (filter === "npm" || filter === "uv" || filter === "staged") return s.kind === filter;
    return true;
  });

  async function handleProbe(s: ManagedServerInfo) {
    const toast = await showToast({ style: Toast.Style.Animated, title: `Testing ${s.wrapper}...` });
    try {
      const paths = getExtensionEnginePaths();
      const rep = await doctorAsync(s.wrapper, paths);
      const r = rep.results[0];
      if (!r) throw new Error("Empty probe result");
      setProbes((prev) => ({ ...prev, [s.wrapper]: r }));
      toast.style = r.ok ? Toast.Style.Success : Toast.Style.Failure;
      toast.title = r.ok
        ? `${s.wrapper}: OK (${r.toolCount} tools, ${r.integrityStatus === "LOCKED_OK" ? "locked ✓" : "unpinned"}, ${r.latencyMs} ms)`
        : `${s.wrapper}: ${r.integrityStatus}`;
    } catch (e) {
      toast.style = Toast.Style.Failure;
      toast.title = "Handshake error";
      toast.message = e instanceof Error ? e.message : String(e);
    }
  }

  async function handleLockOne(s: ManagedServerInfo) {
    const toast = await showToast({ style: Toast.Style.Animated, title: `Pinning tool schemas for ${s.wrapper}...` });
    try {
      const paths = getExtensionEnginePaths();
      const res = await lockServerToolsAsync(s.wrapper, undefined, paths);
      if (res.blockedByPoisoning.length > 0) {
        toast.style = Toast.Style.Failure;
        toast.title = `Blocked: tool-poisoning pattern detected in ${s.wrapper}`;
        toast.message = res.blockedByPoisoning[0]?.findings[0]?.summary;
      } else if (res.lockedCount === 0) {
        toast.style = Toast.Style.Failure;
        toast.title = `Could not query tools/list from ${s.wrapper}`;
      } else {
        toast.style = Toast.Style.Success;
        toast.title = `Locked tool schemas for ${s.wrapper}`;
      }
      await reload();
    } catch (e) {
      toast.style = Toast.Style.Failure;
      toast.title = "Lock failed";
      toast.message = e instanceof Error ? e.message : String(e);
    }
  }

  async function handleToggleSandbox(s: ManagedServerInfo, noNetwork = false) {
    const nextEnabled = noNetwork ? true : !s.sandbox?.enabled;
    const nextNoNet = noNetwork ? !s.sandbox?.noNetwork : Boolean(s.sandbox?.noNetwork);
    try {
      const paths = getExtensionEnginePaths();
      const res = setServerSandboxSync(s.wrapper, { enabled: nextEnabled, noNetwork: nextNoNet }, paths);
      await showToast({
        style: Toast.Style.Success,
        title: res.sandbox?.enabled
          ? `Sandbox enabled for ${s.wrapper}${res.sandbox.noNetwork ? " (Offline)" : ""}`
          : `Sandbox disabled for ${s.wrapper}`,
        message: res.backend,
      });
      await reload();
    } catch (e) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Sandbox update failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function handleToggleClient(s: ManagedServerInfo, cid: string, label: string) {
    const next = !s.clients[cid]?.enabled;
    try {
      const paths = getExtensionEnginePaths();
      toggleClientSync(s.wrapper, cid, next, paths);
      await showToast({
        style: Toast.Style.Success,
        title: `${s.name}: ${next ? "enabled" : "disabled"} in ${label}`,
      });
      await reload();
    } catch (e) {
      await showToast({
        style: Toast.Style.Failure,
        title: `Could not update ${label}`,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function handleExportRaycastBundle() {
    try {
      const paths = getExtensionEnginePaths();
      const res = await exportRaycastBundleAsync(undefined, paths);
      await Clipboard.copy(res.outPath);
      await showToast({
        style: Toast.Style.Success,
        title: `Exported ${res.exportedCount} servers for Raycast Import`,
        message: "Path copied! Run 'Import MCP Servers' in Raycast & select the file",
        primaryAction: {
          title: "Reveal Bundle in Finder",
          onAction: () => void showInFinder(res.outPath),
        },
      });
    } catch (e) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Export failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function handleUpgradeAll() {
    const toast = await showToast({ style: Toast.Style.Animated, title: "Upgrading npm & uv MCP packages..." });
    try {
      const paths = getExtensionEnginePaths();
      const res = await upgradeAllAsync(paths);
      toast.style = res.ok ? Toast.Style.Success : Toast.Style.Failure;
      toast.title = res.ok ? `Upgraded ${res.npmPackages} npm packages & uv tools` : "Upgrade reported warnings";
      toast.message = res.uvSummary;
      await reload();
    } catch (e) {
      toast.style = Toast.Style.Failure;
      toast.title = "Upgrade failed";
      toast.message = e instanceof Error ? e.message : String(e);
    }
  }

  async function handleRemove(s: ManagedServerInfo) {
    const ok = await confirmAlert({
      title: `Remove ${s.wrapper}?`,
      message: "Removes this server from configured MCP hosts, wrapper directory, and manifest.json. Keystore secrets are kept intact.",
      primaryAction: { title: "Remove MCP Server", style: Alert.ActionStyle.Destructive },
    });
    if (!ok) return;
    try {
      const paths = getExtensionEnginePaths();
      removeServerSync(s.wrapper, undefined, paths);
      await showToast({ style: Toast.Style.Success, title: `Removed ${s.wrapper}` });
      await reload();
    } catch (e) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Removal failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  return (
    <List
      isLoading={loading}
      isShowingDetail
      searchBarPlaceholder="Filter local MCP servers, packages, or secrets..."
      searchBarAccessory={
        <List.Dropdown tooltip="Filter MCP Servers" value={filter} onChange={setFilter}>
          <List.Dropdown.Item title={`All Managed (${servers.length})`} value="all" />
          <List.Dropdown.Item title="Active in MCP Hosts" value="active" />
          <List.Dropdown.Item title="Node.js (npm)" value="npm" />
          <List.Dropdown.Item title="Python (uv)" value="uv" />
          <List.Dropdown.Item title="Staged Git Repos" value="staged" />
        </List.Dropdown>
      }
      actions={
        <ActionPanel>
          <Action.Push
            title="Import MCP from README JSON"
            icon={Icon.Clipboard}
            target={<PasteReadmeForm onDone={() => void reload()} />}
          />
          <Action.Push
            title="Add Local MCP Server"
            icon={Icon.Plus}
            target={<AddMcpForm onDone={() => void reload()} />}
          />
        </ActionPanel>
      }
    >
      {filtered.map((s) => {
        const probe = probes[s.wrapper];
        const clientEntries = Object.entries(s.clients);
        const activeCount = clientEntries.filter(([, c]) => c.enabled).length;
        return (
          <List.Item
            key={s.wrapper}
            icon={statusIcon(s, probe)}
            title={s.name}
            subtitle={s.kind}
            keywords={[s.wrapper, s.package || "", s.source || "", ...s.secrets.map((sec) => sec.sourceKey)]}
            accessories={[
              ...(s.sandbox?.enabled
                ? [
                    {
                      icon: Icon.Shield,
                      tag: {
                        value: s.sandbox.noNetwork ? "sandbox · offline" : "sandbox",
                        color: Color.Purple,
                      },
                    },
                  ]
                : []),
              ...(s.toolLock
                ? [{ icon: Icon.Lock, tag: { value: `${s.toolLock.toolCount} tools`, color: Color.Green } }]
                : []),
              ...(probe ? [{ tag: { value: `${probe.latencyMs}ms`, color: probe.ok ? Color.Green : Color.Red } }] : []),
              {
                tag: {
                  value: activeCount > 0 ? `${activeCount} host${activeCount > 1 ? "s" : ""}` : "library",
                  color: activeCount > 0 ? Color.Blue : Color.SecondaryText,
                },
              },
            ]}
            detail={
              <List.Item.Detail
                markdown={buildDetailMarkdown(s, probe)}
                metadata={
                  <List.Item.Detail.Metadata>
                    <List.Item.Detail.Metadata.Label title="Wrapper" text={s.wrapperPath} />
                    <List.Item.Detail.Metadata.Label title="Runtime" text={s.kind.toUpperCase()} />
                    <List.Item.Detail.Metadata.Label
                      title="Tool Lock (Anti-Rug-Pull)"
                      text={
                        s.toolLock
                          ? `Locked (${s.toolLock.toolCount} tools · ${s.toolLock.aggregateSha8})`
                          : "Unpinned (press Cmd+L to lock)"
                      }
                    />
                    <List.Item.Detail.Metadata.Label
                      title="OS Sandbox (Zero-Docker)"
                      text={
                        s.sandbox?.enabled
                          ? `Enabled${s.sandbox.noNetwork ? " + Offline IP Lock" : ""} (blocks ~/.ssh, ~/.aws...)`
                          : "Disabled (press Cmd+S to enable)"
                      }
                    />
                    <List.Item.Detail.Metadata.Separator />
                    <List.Item.Detail.Metadata.TagList title="MCP Hosts">
                      {clientEntries.map(([cid, st]) => (
                        <List.Item.Detail.Metadata.TagList.Item
                          key={cid}
                          text={st.enabled ? `${st.label} ✓` : st.label}
                          color={st.enabled ? Color.Blue : Color.SecondaryText}
                        />
                      ))}
                    </List.Item.Detail.Metadata.TagList>
                    <List.Item.Detail.Metadata.Separator />
                    <List.Item.Detail.Metadata.TagList title="Keystore Secrets">
                      {s.secrets.length === 0 ? (
                        <List.Item.Detail.Metadata.TagList.Item text="None required" color={Color.SecondaryText} />
                      ) : (
                        [...new Map(s.secrets.map((x) => [x.sourceKey, x])).values()].map((sec) => (
                          <List.Item.Detail.Metadata.TagList.Item
                            key={sec.sourceKey}
                            text={sec.presentInKeystore ? `${sec.sourceKey} ✓` : `${sec.sourceKey} MISSING`}
                            color={sec.presentInKeystore ? Color.Green : Color.Red}
                          />
                        ))
                      )}
                    </List.Item.Detail.Metadata.TagList>
                  </List.Item.Detail.Metadata>
                }
              />
            }
            actions={
              <ActionPanel>
                <ActionPanel.Section title="Health & MCP Hosts">
                  <Action title="Test Handshake & Verify Lockfile" icon={Icon.Heartbeat} onAction={() => void handleProbe(s)} />
                  <Action
                    title="Lock / Approve Tool Schemas (Anti-Rug-Pull)"
                    icon={Icon.Lock}
                    shortcut={{ modifiers: ["cmd"], key: "l" }}
                    onAction={() => void handleLockOne(s)}
                  />
                  <Action
                    title={s.sandbox?.enabled ? "Disable Native OS Sandbox" : "Enable Native OS Sandbox (Blocks ~/.ssh, ~/.aws)"}
                    icon={Icon.Shield}
                    shortcut={{ modifiers: ["cmd"], key: "s" }}
                    onAction={() => void handleToggleSandbox(s, false)}
                  />
                  <Action
                    title={s.sandbox?.noNetwork ? "Allow Network Inside Sandbox" : "Sandbox + Block Outbound Network (Offline Tool)"}
                    icon={Icon.WifiDisabled}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "s" }}
                    onAction={() => void handleToggleSandbox(s, true)}
                  />
                  {clientEntries.map(([cid, st], idx) => {
                    const keyEq = SHORTCUT_KEYS[idx];
                    return (
                      <Action
                        key={cid}
                        title={st.enabled ? `Disable in ${st.label}` : `Enable in ${st.label}`}
                        icon={Icon.Plug}
                        shortcut={keyEq ? { modifiers: ["cmd"], key: keyEq } : undefined}
                        onAction={() => void handleToggleClient(s, cid, st.label)}
                      />
                    );
                  })}
                </ActionPanel.Section>
                <ActionPanel.Section title="Raycast Import, Processes & Secrets">
                  <Action
                    title="Export All Servers for Raycast 'Import MCP Servers'"
                    icon={Icon.Upload}
                    shortcut={{ modifiers: ["cmd"], key: "e" }}
                    onAction={() => void handleExportRaycastBundle()}
                  />
                  <Action.Push
                    title="Running MCP Processes & RAM (Kill / Duplicates)"
                    icon={Icon.MemoryChip}
                    shortcut={{ modifiers: ["cmd"], key: "p" }}
                    target={<RunningMcpProcessesView />}
                  />
                  <Action.CopyToClipboard
                    title="Copy Single Raycast MCP Arguments JSON"
                    content={JSON.stringify(s.raycastSnippet.arguments)}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
                  />
                  <Action.CopyToClipboard title="Copy Raycast MCP Command Path" content={s.raycastSnippet.command} />
                  <Action
                    title={inv?.kcAvailable ? "Manage Secrets in kc-keychain" : "View Optional kc-keychain Companion"}
                    icon={{ source: Icon.Key, tintColor: Color.Blue }}
                    shortcut={{ modifiers: ["cmd"], key: "k" }}
                    onAction={() => void openKcCompanionOrDocs("manage-entries")}
                  />
                </ActionPanel.Section>
                <ActionPanel.Section title="Inventory Lifecycle">
                  <Action.Push
                    title="Import MCP from README JSON"
                    icon={Icon.Clipboard}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "v" }}
                    target={<PasteReadmeForm onDone={() => void reload()} />}
                  />
                  <Action.Push
                    title="Add Local MCP Server"
                    icon={Icon.Plus}
                    shortcut={{ modifiers: ["cmd"], key: "n" }}
                    target={<AddMcpForm onDone={() => void reload()} />}
                  />
                  <Action
                    title="Upgrade All Local MCPs"
                    icon={Icon.ArrowUpCircle}
                    shortcut={{ modifiers: ["cmd"], key: "u" }}
                    onAction={() => void handleUpgradeAll()}
                  />
                  <Action
                    title="Reload Inventory"
                    icon={Icon.ArrowClockwise}
                    shortcut={{ modifiers: ["cmd"], key: "r" }}
                    onAction={() => void reload()}
                  />
                  <Action
                    title="Remove MCP Server"
                    icon={Icon.Trash}
                    style={Action.Style.Destructive}
                    shortcut={{ modifiers: ["ctrl"], key: "x" }}
                    onAction={() => void handleRemove(s)}
                  />
                </ActionPanel.Section>
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}
