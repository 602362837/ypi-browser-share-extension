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
if (!manifest.permissions?.includes("storage")) throw new Error("storage permission is required");
if (!manifest.permissions?.includes("debugger")) throw new Error("debugger permission is required for the debugger-first Browser Share extension");
if (!manifest.host_permissions?.some((value) => value.includes("localhost:30141"))) throw new Error("localhost ypi host permission is required");
if (!manifest.host_permissions?.some((value) => value.includes("127.0.0.1:30141"))) throw new Error("127.0.0.1 ypi host permission is required");
if (manifest.host_permissions?.some((value) => value === "<all_urls>")) throw new Error("default host_permissions must not include <all_urls>");
if (manifest.host_permissions?.some((value) => value === "http://*/*" || value === "https://*/*")) {
  throw new Error("broad http/https host access belongs in optional_host_permissions, not default host_permissions");
}
if (!manifest.optional_host_permissions?.includes("http://*/*")) throw new Error("http optional_host_permissions are required for custom ypi service addresses");
if (!manifest.optional_host_permissions?.includes("https://*/*")) throw new Error("https optional_host_permissions are required for custom ypi service addresses");
console.log("YPI Browser Share extension validation passed.");
