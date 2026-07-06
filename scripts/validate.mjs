import { existsSync, readFileSync } from "node:fs";

const required = [
  "manifest.json",
  "src/popup/popup.html",
  "src/popup/popup.css",
  "src/popup/popup.js",
  "src/service-worker/service-worker.js",
  "src/content/snapshot.js",
];
for (const file of required) {
  if (!existsSync(file)) throw new Error(`Missing ${file}`);
}
const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
if (manifest.manifest_version !== 3) throw new Error("manifest_version must be 3");
if (!manifest.permissions?.includes("activeTab")) throw new Error("activeTab permission is required");
if (!manifest.host_permissions?.some((value) => value.includes("localhost:30141"))) throw new Error("localhost ypi host permission is required");
console.log("YPI Browser Share extension validation passed.");
