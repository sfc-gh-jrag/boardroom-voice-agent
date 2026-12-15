// Copy the Vega UMD builds into web/vendor (served as static files, no CDN).
// Skips quietly when the devDependencies are not installed: the committed copies stay.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "web", "vendor");
const files = [
  ["vega", "vega.min.js"],
  ["vega-lite", "vega-lite.min.js"],
  ["vega-embed", "vega-embed.min.js"],
  ["vega-interpreter", "vega-interpreter.min.js"],
];
fs.mkdirSync(out, { recursive: true });
for (const [pkg, file] of files) {
  const src = path.join(root, "node_modules", pkg, "build", file);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(out, file));
  else if (!fs.existsSync(path.join(out, file))) throw new Error(`Missing ${pkg}/build/${file}; run npm ci.`);
}
