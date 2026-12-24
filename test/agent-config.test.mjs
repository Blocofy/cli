import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { AGENTS, planIgnoreLines, planMcpFile, resolveAgent, writePlanned } from "../lib/agent-config.mjs";

const URL_ = "https://app.blocofy.com/mcp/shop";
const made = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "agent-config-"));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const put = (dir, rel, text) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
  return join(dir, rel);
};
const plan = (dir, agent) => planMcpFile({ dir, agent, url: URL_ });

const NEW_FILES = {
  "claude-code": [".mcp.json", { mcpServers: { blocofy: { type: "http", url: URL_ } } }],
  "github-copilot": [".mcp.json", { mcpServers: { blocofy: { type: "http", url: URL_ } } }],
  "gemini-cli": [".gemini/settings.json", { mcpServers: { blocofy: { httpUrl: URL_ } } }],
  cursor: [".cursor/mcp.json", { mcpServers: { blocofy: { url: URL_ } } }],
  opencode: ["opencode.jsonc", { mcp: { blocofy: { type: "remote", url: URL_ } } }],
  amp: [".amp/settings.json", { "amp.mcpServers": { blocofy: { url: URL_ } } }],
};

for (const [agent, [file, doc]] of Object.entries(NEW_FILES)) {
  test(`${agent}: a new ${file} holds the address and no secret field`, () => {
    const dir = tmp();
    const p = plan(dir, agent);
    assert.equal(p.action, "create");
    assert.equal(p.path, join(dir, file));
    assert.equal(existsSync(p.path), false, "planning writes nothing");
    writePlanned(p);
    const text = readFileSync(p.path, "utf8");
    assert.deepEqual(JSON.parse(text), doc);
    assert.doesNotMatch(text, /header|bearer|token|oauth/i);
    assert.equal(plan(dir, agent).action, "same");
  });
}

test("codex: a new .codex/config.toml holds the table; other tables are kept", () => {
  const dir = tmp();
  writePlanned(plan(dir, "codex"));
  assert.equal(readFileSync(join(dir, ".codex/config.toml"), "utf8"), `[mcp_servers.blocofy]\nurl = "${URL_}"\n`);
  assert.equal(plan(dir, "codex").action, "same");

  const other = tmp();
  put(other, ".codex/config.toml", 'model = "x"\n\n[mcp_servers.docs]\ncommand = "d"');
  const p = plan(other, "codex");
  assert.equal(p.action, "add");
  assert.equal(p.content, `model = "x"\n\n[mcp_servers.docs]\ncommand = "d"\n\n[mcp_servers.blocofy]\nurl = "${URL_}"\n`);
});

test("codex: forms that cannot be appended to safely are unreadable", () => {
  for (const text of ['mcp_servers = { docs = { command = "d" } }\n', '[mcp_servers]\ndocs = { command = "d" }\n']) {
    const dir = tmp();
    put(dir, ".codex/config.toml", text);
    const p = plan(dir, "codex");
    assert.equal(p.action, "unreadable", text);
    assert.equal(p.content, null);
    assert.match(p.snippet, /\[mcp_servers\.blocofy\]/);
  }
});

test("codex: another address, a bearer variable or a headers table is a conflict", () => {
  for (const text of [
    '[mcp_servers.blocofy]\nurl = "https://app.blocofy.com/mcp/other"\n',
    `[mcp_servers.blocofy]\nurl = "${URL_}"\nbearer_token_env_var = "BLOCOFY_API_TOKEN"\n`,
    `[mcp_servers.blocofy]\nurl = "${URL_}"\n\n[mcp_servers.blocofy.http_headers]\nAuthorization = "Bearer CANARY"\n`,
    `[mcp_servers.blocofy]\nurl = "${URL_}"\n\n[mcp_servers."blocofy".http_headers]\nAuthorization = "Bearer CANARY"\n`,
    `[mcp_servers.blocofy]\nurl = "${URL_}"\nhttp_headers.Authorization = "Bearer CANARY"\n`,
    `[mcp_servers.blocofy]\nurl = "${URL_}"\n"http_headers" = { Authorization = "Bearer CANARY" }\n`,
    `[mcp_servers.blocofy]\nurl = "${URL_}"\nenabled = false\n`,
    // The entry exists in another spelling: adding the table again would break the file, so it must be replaced.
    '["mcp_servers"."blocofy"]\nurl = "https://x.test"\n',
    'mcp_servers.blocofy.url = "https://x.test"\n',
    '[mcp_servers]\nblocofy = { url = "https://x.test" }\n',
  ]) {
    const dir = tmp();
    put(dir, ".codex/config.toml", text);
    const p = plan(dir, "codex");
    assert.equal(p.action, "conflict", text);
    assert.equal(JSON.stringify(p).includes("CANARY"), false);
  }
});

test("an existing file keeps every other key and its file mode", () => {
  const dir = tmp();
  const f = put(dir, ".mcp.json", JSON.stringify({ mcpServers: { other: { command: "x" } }, note: 1 }));
  chmodSync(f, 0o600);
  const p = plan(dir, "claude-code");
  assert.equal(p.action, "add");
  writePlanned(p);
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { mcpServers: { other: { command: "x" }, blocofy: { type: "http", url: URL_ } }, note: 1 });
  assert.equal(statSync(f).mode & 0o777, 0o600);
});

test("the same entry is left alone, also when the person added a harmless key", () => {
  const dir = tmp();
  const text = `{"mcpServers":{"blocofy":{"url":"${URL_}","type":"http","timeout":9}}}`;
  const f = put(dir, ".mcp.json", text);
  const p = plan(dir, "claude-code");
  assert.equal(p.action, "same");
  assert.equal(p.content, null);
  writePlanned(p);
  assert.equal(readFileSync(f, "utf8"), text);
});

test("another blocofy entry is a conflict that names the old address and fields, never a value", () => {
  const dir = tmp();
  put(dir, ".mcp.json", JSON.stringify({ mcpServers: { blocofy: { type: "http", url: "https://app.blocofy.com/mcp/other?key=CANARY", headers: { Authorization: "Bearer CANARY" } } } }));
  const p = plan(dir, "claude-code");
  assert.equal(p.action, "conflict");
  assert.equal(p.content, null);
  assert.equal(JSON.stringify(p).includes("CANARY"), false);
  assert.match(p.current, /https:\/\/app\.blocofy\.com\/mcp\/other/);
  assert.match(p.current, /headers/);
});

test("the right address with an old key header is still a conflict", () => {
  const dir = tmp();
  put(dir, ".cursor/mcp.json", JSON.stringify({ mcpServers: { blocofy: { url: URL_, headers: { Authorization: "Bearer CANARY" } } } }));
  assert.equal(plan(dir, "cursor").action, "conflict");
});

test("a commented, broken or oddly shaped JSON file is unreadable and the snippet is given", () => {
  for (const text of ['{\n  // mine\n  "mcp": {}\n}', "{ nope", "[]", '{"mcp":"x"}']) {
    const dir = tmp();
    const f = put(dir, "opencode.jsonc", text);
    const p = plan(dir, "opencode");
    assert.equal(p.action, "unreadable", text);
    assert.equal(p.content, null);
    assert.ok(p.snippet.includes(URL_));
    assert.equal(readFileSync(f, "utf8"), text);
  }
});

test("opencode: a file that already uses mcp.servers keeps that form; a switched-off entry is a conflict", () => {
  const dir = tmp();
  put(dir, "opencode.jsonc", JSON.stringify({ mcp: { servers: { docs: { type: "local", command: ["d"] } } } }));
  assert.deepEqual(JSON.parse(plan(dir, "opencode").content).mcp, { servers: { docs: { type: "local", command: ["d"] }, blocofy: { type: "remote", url: URL_ } } });
  const off = tmp();
  put(off, "opencode.jsonc", JSON.stringify({ mcp: { blocofy: { type: "remote", url: URL_, enabled: false } } }));
  assert.equal(plan(off, "opencode").action, "conflict");
});

test("opencode: an existing opencode.json is used, and servers directly under `mcp` keep that form", () => {
  const dir = tmp();
  put(dir, "opencode.json", JSON.stringify({ mcp: { docs: { type: "local", command: ["d"] } } }));
  const p = plan(dir, "opencode");
  assert.equal(p.path, join(dir, "opencode.json"));
  assert.deepEqual(JSON.parse(p.content).mcp, { docs: { type: "local", command: ["d"] }, blocofy: { type: "remote", url: URL_ } });
});

test("windsurf has no project file: only the address is given", () => {
  const p = plan(tmp(), "windsurf");
  assert.deepEqual([p.action, p.path, p.content], ["none", null, null]);
  assert.ok(p.snippet.includes(URL_));
});

test("a symlinked config, parent folder or .gitignore is refused", () => {
  const out = tmp();
  const code = { code: "AGENT_CONFIG_SYMLINK" };
  const a = tmp();
  symlinkSync(put(out, "real.json", "{}"), join(a, ".mcp.json"));
  assert.throws(() => plan(a, "claude-code"), code);
  const b = tmp();
  symlinkSync(out, join(b, ".codex"));
  assert.throws(() => plan(b, "codex"), code);
  const c = tmp();
  symlinkSync(join(out, "missing"), join(c, ".gitignore"));
  assert.throws(() => planIgnoreLines(c, ["x"]), code);
});

test("resolveAgent: ids, aliases, and null for an unknown name", () => {
  for (const id of Object.keys(AGENTS)) assert.equal(resolveAgent(id), id);
  assert.deepEqual(["claude", "copilot", "copilot-cli", "codex-cli", "gemini", "devin"].map(resolveAgent), ["claude-code", "github-copilot", "github-copilot", "codex", "gemini-cli", "windsurf"]);
  for (const bad of ["vim", "", undefined, true, "constructor"]) assert.equal(resolveAgent(bad), null);
});

test("planIgnoreLines adds the missing lines once and keeps the file", () => {
  const dir = tmp();
  const f = put(dir, ".gitignore", "node_modules\n.env.local");
  const p = planIgnoreLines(dir, [".blocofy/local.json", ".env.local"]);
  assert.deepEqual(p.added, [".blocofy/local.json"]);
  writePlanned(p);
  assert.equal(readFileSync(f, "utf8"), "node_modules\n.env.local\n.blocofy/local.json\n");
  assert.deepEqual([planIgnoreLines(dir, [".env.local"]).added, planIgnoreLines(dir, [".env.local"]).content], [[], null]);
});
