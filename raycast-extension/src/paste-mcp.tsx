import { Action, ActionPanel, Color, Form, Icon, Toast, showToast, useNavigation } from "@raycast/api";
import { useEffect, useMemo, useState } from "react";
import { importReadmeSnippetAsync, listManagedServersAsync, parseReadmeMcpSnippet } from "./core/engine";
import { getExtensionEnginePaths, openKcCompanionOrDocs } from "./prefs";

export function PasteReadmeForm({ onDone }: { onDone?: () => void }) {
  const { pop } = useNavigation();
  const [snippet, setSnippet] = useState("");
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

  const preview = useMemo(() => {
    if (!snippet.trim()) return null;
    try {
      const specs = parseReadmeMcpSnippet(snippet);
      return { ok: true as const, specs };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  }, [snippet]);

  async function handleSubmit() {
    if (!snippet.trim()) {
      await showToast({ style: Toast.Style.Failure, title: "Paste a README MCP JSON snippet first" });
      return;
    }
    setSubmitting(true);
    const toast = await showToast({ style: Toast.Style.Animated, title: "Installing & staging MCP server(s)..." });
    try {
      const paths = getExtensionEnginePaths();
      const results = await importReadmeSnippetAsync(snippet, selectedClients, paths);
      const missingAll = [...new Set(results.flatMap((r) => r.missingSecrets))];
      toast.style = Toast.Style.Success;
      toast.title = `Imported ${results.length} MCP server(s): ${results.map((r) => r.name).join(", ")}`;
      if (missingAll.length > 0) {
        toast.message = `Store in Keychain (Cmd+K): ${missingAll.join(", ")}`;
      }
      if (onDone) {
        onDone();
        pop();
      }
    } catch (err) {
      toast.style = Toast.Style.Failure;
      toast.title = "Import failed";
      toast.message = err instanceof Error ? err.message : String(err);
    } finally {
      setSubmitting(false);
    }
  }

  let previewText = "Paste any `mcpServers` or `servers` JSON/JSONC block from a GitHub README. `npx` and `uvx` packages will be installed locally outside ~/Documents, and secret env keys are automatically converted to Keychain references.";
  if (preview) {
    if (preview.ok) {
      previewText = preview.specs
        .map((s) => {
          const secInfo = s.secrets.length > 0 ? ` · secrets -> Keychain: ${s.secrets.join(", ")}` : " · no secrets";
          return `Detected [${s.runtime.toUpperCase()}] ${s.name} -> ${s.pkg}${secInfo}`;
        })
        .join("\n");
    } else {
      previewText = `Parse warning: ${preview.error}`;
    }
  }

  return (
    <Form
      isLoading={submitting}
      navigationTitle="Import MCP from README JSON"
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Install & Sync Parsed Server(s)" icon={Icon.Download} onSubmit={() => void handleSubmit()} />
          <Action
            title={kcAvailable ? "Store Secret in kc-keychain" : "Install Optional kc-keychain Companion"}
            icon={{ source: Icon.Key, tintColor: Color.Blue }}
            shortcut={{ modifiers: ["cmd"], key: "k" }}
            onAction={() => void openKcCompanionOrDocs("add-entry")}
          />
        </ActionPanel>
      }
    >
      <Form.TextArea
        id="snippet"
        title="README JSON Snippet"
        placeholder={'{\n  "mcpServers": {\n    "shodan": {\n      "command": "npx",\n      "args": ["-y", "@burtthecoder/mcp-shodan"],\n      "env": {\n        "SHODAN_API_KEY": "YOUR_KEY_HERE"\n      }\n    }\n  }\n}'}
        value={snippet}
        onChange={setSnippet}
      />
      <Form.Description title="Live Detection" text={previewText} />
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
  return <PasteReadmeForm />;
}
