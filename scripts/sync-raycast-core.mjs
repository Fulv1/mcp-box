import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_CORE = path.join(ROOT, "src", "core");
const DST_CORE = path.join(ROOT, "raycast-extension", "src", "core");

fs.mkdirSync(DST_CORE, { recursive: true });
for (const fn of fs.readdirSync(SRC_CORE)) {
  if (!fn.endsWith(".ts")) continue;
  const raw = fs.readFileSync(path.join(SRC_CORE, fn), "utf8");
  const adapted = raw.replace(/(from\s+["']\.\/[a-zA-Z0-9_-]+)\.js(["'])/g, "$1$2");
  fs.writeFileSync(path.join(DST_CORE, fn), adapted, "utf8");
}
