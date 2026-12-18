import { LaunchType, getPreferenceValues, launchCommand, open } from "@raycast/api";
import os from "node:os";
import path from "node:path";
import { EnginePaths, resolveEnginePaths } from "./core/engine";

interface McpBoxPrefs {
  configDir?: string;
  binDir?: string;
}

function expandTilde(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function getExtensionEnginePaths(): EnginePaths {
  const prefs = getPreferenceValues<McpBoxPrefs>();
  const base = resolveEnginePaths();
  const cfgRoot = prefs.configDir?.trim() ? expandTilde(prefs.configDir.trim()) : path.dirname(base.manifestPath);
  const binDir = prefs.binDir?.trim() ? expandTilde(prefs.binDir.trim()) : base.binDir;
  return {
    ...base,
    binDir,
    manifestPath: path.join(cfgRoot, "manifest.json"),
    settingsPath: path.join(cfgRoot, "settings.json"),
  };
}

export async function openKcCompanionOrDocs(command: "manage-entries" | "add-entry"): Promise<void> {
  try {
    await launchCommand({
      name: command,
      type: LaunchType.UserInitiated,
      extensionName: "kc-keychain",
      ownerOrAuthorName: "Fulv1",
    });
  } catch {
    await open("https://github.com/Fulv1/kc-keychain");
  }
}
