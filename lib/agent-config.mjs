import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { TargetError } from "./target.mjs";

/**
 * The MCP file of each coding agent, for `blocofy agent setup`. A plan is computed first and written later, so a
 * refused setup leaves the folder untouched. Only the server address is ever written: the agent signs in with the
 * browser (OAuth), and no plan repeats a value of an existing entry other than its address.
 */
const BROWSER_LOGIN = "Ajanı bu klasörde açın; Blocofy MCP bağlantısı için tarayıcı onayı ister.";
export const AGENTS = {
  "claude-code": { files: [".mcp.json"], at: ["mcpServers"], entry: (url) => ({ type: "http", url }), login: "Claude Code'u bu klasörde açın, /mcp yazın, blocofy'yi seçip tarayıcıda onaylayın." },
  "github-copilot": { files: [".mcp.json"], at: ["mcpServers"], entry: (url) => ({ type: "http", url }), login: BROWSER_LOGIN },
  codex: { files: [".codex/config.toml"], login: "Codex'i bu klasörde bir kez açıp klasöre güvenin (güvenmeden MCP dosyasını okumaz), sonra  codex mcp login blocofy  komutunu çalıştırıp tarayıcıda onaylayın." },
  "gemini-cli": { files: [".gemini/settings.json"], at: ["mcpServers"], entry: (url) => ({ httpUrl: url }), login: "Gemini CLI'yi bu klasörde açın, /mcp auth blocofy yazıp tarayıcıda onaylayın." },
  cursor: { files: [".cursor/mcp.json"], at: ["mcpServers"], entry: (url) => ({ url }), login: BROWSER_LOGIN },
  opencode: { files: ["opencode.jsonc", "opencode.json"], at: ["mcp"], entry: (url) => ({ type: "remote", url }), login: "Bu klasörde  opencode mcp auth blocofy  komutunu çalıştırıp tarayıcıda onaylayın." },
  amp: { files: [".amp/settings.json"], at: ["amp.mcpServers"], entry: (url) => ({ url }), login: "Bu klasörde  amp mcp approve blocofy  komutunu çalıştırın, sonra Amp'i açıp tarayıcıda onaylayın." },
  windsurf: { files: [], login: "Bu ajan MCP adresini proje klasöründen okumaz: adresi ajanın kendi MCP ayarlarına ekleyin, sonra tarayıcıda onaylayın." },
};
const ALIASES = { claude: "claude-code", copilot: "github-copilot", "copilot-cli": "github-copilot", "codex-cli": "codex", gemini: "gemini-cli", devin: "windsurf" };

export function resolveAgent(name) {
  if (Object.hasOwn(AGENTS, name)) return name;
  return Object.hasOwn(ALIASES, name) ? ALIASES[name] : null;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The file's text, or null when it does not exist. A symlink on the way (inside `dir`) is refused. */
function readInside(dir, rel) {
  const parts = rel.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const p = join(dir, ...parts.slice(0, i));
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink() || (i < parts.length ? !st.isDirectory() : !st.isFile())) {
      throw new TargetError("AGENT_CONFIG_SYMLINK", `${p} is a symlink or not a regular file/folder. Nothing was written.`, { path: p }, 1);
    }
  }
  return readFileSync(join(dir, rel), "utf8");
}

/** Origin + path of an address: a query or userinfo may hold a key. */
function plainAddress(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "?";
  }
}
const AUTH_FIELD = /header|bearer|token|auth|key|env/i;
const describe = (url, fields) => `${plainAddress(url)}${fields.length ? ` (${fields.join(", ")})` : ""}`;

/**
 * What must happen to the agent's MCP file: `create` | `add` | `same` | `none` (no project file) | `conflict`
 * (another blocofy entry; `current` describes it) | `unreadable`. `content` is the new text, null when nothing is written.
 */
export function planMcpFile({ dir, agent, url }) {
  const a = AGENTS[agent];
  if (!a.files.length) return { action: "none", path: null, content: null, snippet: url };
  const found = a.files.map((rel) => [rel, readInside(dir, rel)]);
  const [rel, text] = found.find(([, t]) => t !== null) ?? found[0];
  const path = join(dir, rel);
  return { path, content: null, ...(agent === "codex" ? planToml(text, url) : planJson(text, a, url)) };
}

function planJson(text, { at, entry }, url) {
  const wanted = entry(url);
  let where = at;
  const nest = (keys, value) => keys.reduceRight((v, k) => ({ [k]: v }), value);
  const render = (doc) => JSON.stringify(doc, null, 2) + "\n";
  const snippet = () => render(nest([...where, "blocofy"], wanted));
  if (text === null) return { action: "create", content: snippet(), snippet: snippet() };

  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    doc = null;
  }
  if (!isObj(doc)) return { action: "unreadable", snippet: snippet() };
  // OpenCode reads servers directly under `mcp` in every version; only a file that already uses `mcp.servers` keeps it.
  if (at[0] === "mcp" && isObj(doc.mcp?.servers) && !("type" in doc.mcp.servers) && !Object.hasOwn(doc.mcp, "blocofy")) where = ["mcp", "servers"];

  let holder = doc;
  for (const k of where) {
    if (!Object.hasOwn(holder, k)) holder[k] = {};
    holder = holder[k];
    if (!isObj(holder)) return { action: "unreadable", snippet: snippet() };
  }
  if (Object.hasOwn(holder, "blocofy")) {
    const old = holder.blocofy;
    const extra = isObj(old) ? Object.keys(old).filter((k) => !(k in wanted)) : [];
    if (isObj(old) && Object.keys(wanted).every((k) => old[k] === wanted[k]) && !extra.some((k) => AUTH_FIELD.test(k)) && old.enabled !== false) return { action: "same", snippet: snippet() };
    return { action: "conflict", snippet: snippet(), current: describe(old?.url ?? old?.httpUrl, extra) };
  }
  holder.blocofy = wanted;
  return { action: "add", content: render(doc), snippet: snippet() };
}

/**
 * No TOML parser here: the table is only ever appended. An existing blocofy entry is `same` only when every line of it
 * is understood; in any other spelling it is a conflict (adding the table again would break the file).
 */
function planToml(text, url) {
  const snippet = `[mcp_servers.blocofy]\nurl = ${JSON.stringify(url)}\n`;
  if (text === null) return { action: "create", content: snippet, snippet };
  const lines = text.split(/\r?\n/).filter((l) => !/^\s*(#|$)/.test(l));
  const header = (l) => /^\s*\[/.test(l);
  const start = lines.findIndex((l) => /^\s*\[mcp_servers\.blocofy\]\s*(#.*)?$/.test(l));
  if (start !== -1) {
    const end = lines.findIndex((l, i) => i > start && header(l));
    const keys = {};
    const extra = [];
    for (const l of lines.slice(start + 1, end === -1 ? undefined : end)) {
      const m = /^\s*([\w-]+)\s*=\s*(.*?)\s*$/.exec(l);
      if (m) keys[m[1]] = m[2];
      else extra.push(/^\s*["']?([\w-]+)["']?\s*[.=]/.exec(l)?.[1] ?? "?");
    }
    const unknown = extra.length > 0;
    const old = /^(["'])(.*?)\1/.exec(keys.url ?? "")?.[2];
    extra.push(...Object.keys(keys).filter((k) => k !== "url"));
    for (const l of lines) {
      const sub = /^\s*\[\s*["']?mcp_servers["']?\s*\.\s*["']?blocofy["']?\s*\.\s*["']?([\w-]+)/.exec(l);
      if (sub) extra.push(sub[1]);
    }
    if (old === url && !unknown && !extra.some((k) => AUTH_FIELD.test(k)) && !/^false\b/.test(keys.enabled ?? "")) return { action: "same", snippet };
    return { action: "conflict", snippet, current: describe(old, extra) };
  }
  const blocked = (l) => /^\s*["']?mcp_servers["']?\s*[.=]/.test(l) || /^\s*\[\s*["']?mcp_servers["']?\s*\]/.test(l) || /^\s*\[\s*["']?mcp_servers["']?\s*\.\s*["']?blocofy["']?\s*[\].]/.test(l);
  if (lines.some(blocked)) return lines.some((l) => /\bblocofy\b/.test(l)) ? { action: "conflict", snippet, current: describe(null, []) } : { action: "unreadable", snippet };
  return { action: "add", content: text.trim() ? `${text.trimEnd()}\n\n${snippet}` : snippet, snippet };
}

/** The `.gitignore` with the missing `lines` appended: `{ path, content (null: nothing to add), added }`. */
export function planIgnoreLines(dir, lines) {
  const text = readInside(dir, ".gitignore") ?? "";
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const added = lines.filter((l) => !have.has(l));
  const content = added.length ? `${text}${text && !text.endsWith("\n") ? "\n" : ""}${added.join("\n")}\n` : null;
  return { path: join(dir, ".gitignore"), content, added };
}

/** Write a plan: a temp file in the same folder, renamed into place; an existing file keeps its mode. */
export function writePlanned({ path, content }) {
  if (content === null) return;
  mkdirSync(dirname(path), { recursive: true });
  const old = lstatSync(path, { throwIfNoEntry: false });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
    chmodSync(tmp, old ? old.mode & 0o777 : 0o644);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
