// Builds the web app into dist/: copies the files, checks every JavaScript module
// parses, fills in the service worker's precache list and version, and writes
// gzip versions the server sends to browsers that accept them. No dependencies.
import { readdir, readFile, writeFile, mkdir, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gzipSync, constants } from "node:zlib";
import { join, relative, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "web");
const out = join(root, "dist");

async function walk(dir) {
  const files = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files.push(...(await walk(p)));
    else files.push(p);
  }
  return files;
}

await rm(out, { recursive: true, force: true });
const files = await walk(src);
const hash = createHash("sha256");
const precache = [];
const compressible = new Set([".html", ".js", ".mjs", ".css", ".svg", ".webmanifest", ".json"]);

for (const file of files.sort()) {
  const rel = "/" + relative(src, file).split("\\").join("/");
  const data = await readFile(file);
  if (extname(file) === ".js") {
    const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    if (check.status !== 0) {
      console.error(`Syntax error in ${rel}:\n${check.stderr}`);
      process.exit(1);
    }
  }
  hash.update(rel).update(data);
  if (rel !== "/sw.js") precache.push(rel === "/index.html" ? "/" : rel);
}
precache.push("/index.html");
const version = hash.digest("hex").slice(0, 12);

// Cache busting: every JS/CSS/manifest URL gets ?v=<build version>, so a new build is
// never served from a browser or CDN cache (Cloudflare rewrites max-age for .js/.css).
const versioned = /\.(m?js|css|webmanifest)$/;
for (let i = 0; i < precache.length; i++) {
  if (versioned.test(precache[i]) && !precache[i].startsWith("/js/vendor/")) precache[i] += `?v=${version}`;
}
const addV = (u) => `${u}?v=${version}`;
function versionRefs(rel, text) {
  if (rel.startsWith("js/vendor/")) return text;
  if (rel.endsWith(".html")) {
    return text.replace(/((?:href|src)=")(\/(?:js\/[^"?]+\.m?js|[^"/?]+\.css|manifest\.webmanifest))"/g,
      (_m, a, u) => `${a}${addV(u)}"`);
  }
  if (/\.m?js$/.test(rel) && rel !== "sw.js") {
    return text
      .replace(/((?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'])(\.{1,2}\/[^"'?]+?\.m?js)(["'])/g,
        (_m, a, u, b) => `${a}${u.includes("/vendor/") ? u : addV(u)}${b}`)
      .replace(/(["'])(\/js\/[^"'?]+\.m?js)\1/g, (_m, q, u) => `${q}${u.startsWith("/js/vendor/") ? u : addV(u)}${q}`);
  }
  return text;
}

for (const file of files) {
  const rel = relative(src, file);
  let data = await readFile(file);
  if (/\.(m?js|html)$/.test(rel) && rel !== "sw.js") {
    data = Buffer.from(versionRefs(rel.split("\\").join("/"), data.toString()));
  }
  if (rel === "sw.js") {
    data = Buffer.from(data.toString()
      .replace("__VERSION__", version)
      .replace("__PRECACHE__", JSON.stringify(precache.filter((p) => !p.endsWith(".png") || p.includes("icon-192")), null, 0)));
  }
  const dest = join(out, rel);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, data);
  if (compressible.has(extname(file)) && data.length > 512) {
    await writeFile(dest + ".gz", gzipSync(data, { level: constants.Z_BEST_COMPRESSION }));
  }
}

let total = 0;
for (const f of await walk(out)) if (!f.endsWith(".gz")) total += (await stat(f)).size;
console.log(`web app built: ${files.length} files, ${(total / 1024).toFixed(0)} KB, version ${version}`);
