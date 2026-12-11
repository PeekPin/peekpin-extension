#!/usr/bin/env node
// Builds the zip uploaded to the Chrome Web Store:
//   node scripts/package.mjs [out.zip]        (default: dist/peekpin-extension-<version>.zip)
//
// The repo's manifest.json carries the store item's public key as "key" so unpacked dev builds get the store ID;
// the store rejects uploads whose manifest has a "key", so it is stripped here.
// The build also fails if runtime scripts gain network or dynamic-code calls, which PRIVACY.md promises never to make.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = ["manifest.json", "background.js", "content", "popup", "_locales", "icons"];
const FORBIDDEN_JS = [
  { name: "network request", re: /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/ },
  { name: "dynamic code", re: /\beval\s*\(|\bnew\s+Function\s*\(/ },
];

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(full);
    return entry.name.endsWith(".js") ? [full] : [];
  });
}

const staging = fs.mkdtempSync(path.join(os.tmpdir(), "peekpin-extension-"));
try {
  for (const item of RUNTIME) fs.cpSync(path.join(root, item), path.join(staging, item), { recursive: true });

  const manifestPath = path.join(staging, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  delete manifest.key;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  const violations = jsFiles(staging).flatMap((file) => {
    const source = fs.readFileSync(file, "utf8");
    return FORBIDDEN_JS.filter((rule) => rule.re.test(source)).map((rule) => `${path.relative(staging, file)}: ${rule.name}`);
  });
  if (violations.length > 0) throw new Error(`Refusing to package:\n  ${violations.join("\n  ")}`);

  const zipPath = path.resolve(process.argv[2] ?? path.join(root, "dist", `peekpin-extension-${manifest.version}.zip`));
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.rmSync(zipPath, { force: true });
  execFileSync("zip", ["-rqX", zipPath, ...RUNTIME, "-x", "*.DS_Store"], { cwd: staging, stdio: "inherit" });
  console.log(`v${manifest.version} → ${zipPath}`);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
