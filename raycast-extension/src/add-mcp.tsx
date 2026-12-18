import { Action, ActionPanel, Color, Form, Icon, Toast, showToast, useNavigation } from "@raycast/api";
import { useEffect, useState } from "react";
import { addServerAsync, listManagedServersAsync } from "./core/engine";
import { getExtensionEnginePaths, openKcCompanionOrDocs } from "./prefs";

export function AddMcpForm({ onDone }: { onDone?: () => void }) {
  const { pop } = useNavigation();
  const [name, setName] = useState("");
  const [runtime, setRuntime] = useState<"npm" | "uv">("npm");
  const [pkg, setPkg] = useState("");
  const [uvWith, setUvWith] = useState("mcp<2");
  const [binName, setBinName] = useState("");
  const [secretsRaw, setSecretsRaw] = useState("");
  const [extraArgsRaw, setExtraArgsRaw] = useState("");
  const [envPairsRaw, setEnvPairsRaw] = useState("");
  const [availableClients, setAvailableClients] = useState<Array<{ id: string; label: string }>>([]);
  const [selectedClients, setSelectedClients] = useState<string[]>([]);
  const [kcAvailable, setKcAvailable] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const paths = getExtensionEnginePaths();
        const data = await listManagedServersAsync(paths);
        setAvailableClients(data.availableClients);
        setSelectedClients(data.availableClients.map((c) => c.id));
        setKcAvailable(data.kcAvailable);
      } catch {
        // ignore initial load error
      }
    })();
  }, []);

  async function handleSubmit() {
    if (!name.trim() || !pkg.trim()) {
      await showToast({ style: Toast.Style.Failure, title: "Server name and package are required" });
      return;
    }
    const secrets = secretsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const extraArgs = extraArgsRaw.split(/\s+/).map((s) => s.trim()).filter(Boolean);
    const envPairs = envPairsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const uvDeps = runtime === "uv" ? uvWith.split(",").map((s) => s.trim()).filter(Boolean) : [];

    setSubmitting(true);
    const toast = await showToast({ style: Toast.Style.Animated, title: `Installing ${pkg.trim()}...` });
    try {
      const paths = getExtensionEnginePaths();
      const res = await addServerAsync(
        {
          name: name.trim(),
          runtime,
          pkg: pkg.trim(),
          uvWith: uvDeps,
          binName: binName.trim() || undefined,
          secrets,
          extraArgs,
          envPairs,
          targetClientIds: selectedClients,
        },
        paths,
      );
      toast.style = Toast.Style.Success;
      toast.title = `${res.wrapper} installed (${res.updatedClients.join(", ") || "manifest only"})`;
      if (res.missingSecrets.length > 0) {
        toast.message = `Missing in Keychain: ${res.missingSecrets.join(", ")} (press Cmd+K)`;
      } else if (res.handshakeOk) {
        toast.message = `Handshake OK (${res.handshakeMs} ms)`;
      }
      if (onDone) {
        onDone();
        pop();
      }
    } catch (e) {
      toast.style = Toast.Style.Failure;
      toast.title = "Failed to install MCP server";
      toast.message = e instanceof Error ? e.message : String(e);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Form
      isLoading={submitting}
      navigationTitle="Add Local MCP Server"
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Install & Register MCP Server" icon={Icon.Download} onSubmit={() => void handleSubmit()} />
          <Action
            title={kcAvailable ? "Store Secret in kc-keychain" : "Install Optional kc-keychain Companion"}
            icon={{ source: Icon.Key, tintColor: Color.Blue }}
            shortcut={{ modifiers: ["cmd"], key: "k" }}
            onAction={() => void openKcCompanionOrDocs("add-entry")}
          />
        </ActionPanel>
      }
    >
      <Form.Description text="Installs the server once outside TCC-restricted ~/Documents, verifies its JSON-RPC handshake, and registers it across selected MCP hosts." />
      <Form.TextField id="name" title="Server Name" placeholder="shodan" value={name} onChange={setName} />
      <Form.Dropdown id="runtime" title="Runtime" value={runtime} onChange={(v) => setRuntime(v as "npm" | "uv")}>
        <Form.Dropdown.Item value="npm" title="Node.js (npm local prefix)" icon={Icon.Box} />
        <Form.Dropdown.Item value="uv" title="Python (uv tool)" icon={Icon.Terminal} />
      </Form.Dropdown>
      <Form.TextField
        id="pkg"
        title="Package Name"
        placeholder={runtime === "npm" ? "@burtthecoder/mcp-shodan" : "mcp-pandoc"}
        value={pkg}
        onChange={setPkg}
      />
      {runtime === "uv" && (
        <Form.TextField
          id="uvWith"
          title="Extra uv Dependencies"
          placeholder="mcp<2"
          value={uvWith}
          onChange={setUvWith}
        />
      )}
      <Form.TextField
        id="binName"
        title="Binary Name Override"
        placeholder="Optional (auto-detected)"
        value={binName}
        onChange={setBinName}
      />
      <Form.Separator />
      <Form.TextField
        id="secrets"
        title="Keychain Secrets (Optional)"
        placeholder="SHODAN_API_KEY or MAIL_TOKEN=INFOMANIAK_API_KEY"
        value={secretsRaw}
        onChange={setSecretsRaw}
        info={
          kcAvailable
            ? "Injected in RAM via kc exec (zero plaintext on disk). Press Cmd+K to add a secret."
            : "Optional: install kc-keychain (Cmd+K) to inject secrets from macOS Keychain."
        }
      />
      <Form.TextField
        id="extraArgs"
        title="Extra CLI Arguments"
        placeholder="Optional space-separated arguments"
        value={extraArgsRaw}
        onChange={setExtraArgsRaw}
      />
      <Form.TextField
        id="envPairs"
        title="Non-Secret Env Vars"
        placeholder="Optional KEY=VALUE,KEY2=VALUE2"
        value={envPairsRaw}
        onChange={setEnvPairsRaw}
      />
      {availableClients.length > 0 && (
        <Form.TagPicker
          id="clients"
          title="Target MCP Hosts"
          value={selectedClients}
          onChange={setSelectedClients}
        >
          {availableClients.map((c) => (
            <Form.TagPicker.Item key={c.id} value={c.id} title={c.label} />
          ))}
        </Form.TagPicker>
      )}
    </Form>
  );
}

export default function Command() {
  return <AddMcpForm />;
}
