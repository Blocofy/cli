import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";

/**
 * Reading local theme files + livereload helpers. `readLocalTemplates` mirrors the
 * platform's own theme loader exactly: files whose top-level directory is one of
 * THEME_DIRS, keyed by relative path with the `.liquid` extension stripped.
 */

// Mirror of the platform's theme-paths.ts THEME_DIRS (incl. `layer`, added M5 B1 — 0.5.0 closes the
// drift where a pulled layer/ file was silently dropped from the next push; `locales`, added CF-T5, for
// legacy locale files `locales/<tag>.json` / `locales/<tag>.default.json`). `locales` is not a Liquid
// kind (raw content, like `asset` — no `.liquid` stripped on push or re-added on pull). The CLI does not
// validate the tag regex or require a `.json` extension under `locales/` — it reads/writes/sends whatever
// is there and lets the platform's own write-time validation (tag format, JSON-ness) reject a bad file;
// duplicating that check here would drift from the server's rules.
export const THEME_DIRS = new Set(["layout", "section", "block", "layer", "partial", "asset", "template", "locales"]);
const LIQUID_KINDS = new Set(["layout", "section", "block", "partial", "template"]);

/**
 * Stripped key → on-disk path: re-adds `.liquid` for Liquid kinds, leaves assets
 * raw. Used by `pull` when writing to disk (the inverse of readLocalTemplates).
 */
export function localPathFor(key) {
  const top = key.split("/")[0] ?? "";
  // Platform repoPathFor aynası (0.5.0): `.liquid` yalnız UZANTISIZ basename'lere — `template/index.json`
  // diske AYNEN yazılır; eski kural onu `.json.liquid` yapıp git-checkout'lu bir çalışma dizininde
  // repo'daki gerçek dosyanın yanına churn-ikizi düşürüyordu.
  const base = key.split("/").pop() ?? "";
  return LIQUID_KINDS.has(top) && !base.includes(".") ? `${key}.liquid` : key;
}

/** Turn a theme directory into a `{ path: content }` map (sent to dev-render). */
export function readLocalTemplates(dir) {
  const out = {};
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      const rel = relative(dir, full).split(sep).join("/");
      const top = rel.split("/")[0] ?? "";
      // config/ dizininden YALNIZ settings_schema.json senkronlanır (tema-ayarları
      // şeması); color_schemes.json/theme.json kendi sistemlerinde. Platform tarafıyla
      // (github-sync mapRepoPath / theme-write themeWriteKind) simetrik tek-path istisnası.
      if (rel !== "config/settings_schema.json" && !THEME_DIRS.has(top)) continue;
      out[rel.endsWith(".liquid") ? rel.slice(0, -7) : rel] = readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return out;
}

const LIVERELOAD_PATH = "/__blocofy_livereload";

const LIVERELOAD_SNIPPET = `<script>
(function(){try{var es=new EventSource(${JSON.stringify(LIVERELOAD_PATH)});es.onmessage=function(e){if(e.data==="reload")location.reload();};}catch(_){}})();
</script>`;

export { LIVERELOAD_PATH };

/** Inject the livereload script into rendered HTML (before </body>). */
export function injectLivereload(html) {
  if (typeof html !== "string") return html;
  return html.includes("</body>")
    ? html.replace("</body>", LIVERELOAD_SNIPPET + "</body>")
    : html + LIVERELOAD_SNIPPET;
}

const CONTENT_TYPES = {
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain",
  ".map": "application/json",
};

/** Content-type from a file extension (for static asset serving). */
export function contentTypeFor(p) {
  return CONTENT_TYPES[extname(p).toLowerCase()] ?? "application/octet-stream";
}
