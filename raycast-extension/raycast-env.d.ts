/// <reference types="@raycast/api">

/* 🚧 🚧 🚧
 * This file is auto-generated from the extension's manifest.
 * Do not modify manually. Instead, update the `package.json` file.
 * 🚧 🚧 🚧 */

/* eslint-disable @typescript-eslint/ban-types */

type ExtensionPreferences = {
  /** MCP Box Config Directory - Directory containing manifest.json and optional settings.json. */
  "configDir": string,
  /** Wrapper Bin Directory - Directory where standalone MCP wrapper binaries are placed. */
  "binDir": string
}

/** Preferences accessible in all the extension's commands */
declare type Preferences = ExtensionPreferences

declare namespace Preferences {
  /** Preferences accessible in the `manage-mcps` command */
  export type ManageMcps = ExtensionPreferences & {}
  /** Preferences accessible in the `paste-mcp` command */
  export type PasteMcp = ExtensionPreferences & {}
  /** Preferences accessible in the `running-mcps` command */
  export type RunningMcps = ExtensionPreferences & {}
  /** Preferences accessible in the `add-mcp` command */
  export type AddMcp = ExtensionPreferences & {}
  /** Preferences accessible in the `doctor-mcps` command */
  export type DoctorMcps = ExtensionPreferences & {}
}

declare namespace Arguments {
  /** Arguments passed to the `manage-mcps` command */
  export type ManageMcps = {}
  /** Arguments passed to the `paste-mcp` command */
  export type PasteMcp = {}
  /** Arguments passed to the `running-mcps` command */
  export type RunningMcps = {}
  /** Arguments passed to the `add-mcp` command */
  export type AddMcp = {}
  /** Arguments passed to the `doctor-mcps` command */
  export type DoctorMcps = {}
}

