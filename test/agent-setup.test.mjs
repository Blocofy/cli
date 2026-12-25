import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { runAgentSetup } from "../lib/agent-setup.mjs";
import { TargetError } from "../lib/target.mjs";
import { setLocalContext } from "../lib/theme-work.mjs";

const BIN = fileURLToPath(new URL("../bin/blocofy.mjs", import.meta.url));
const ORIGIN = "https://app.blocofy.com";
const SITE = { id: "s7k2p9", slug: "shop", name: "Shop", domain: null };
const IDENTITY = { site: SITE, platformOrigin: ORIGIN };
const MCP = `${ORIGIN}/mcp/shop`;
const made = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "agent-setup-"));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const cliLogin = (over = {}) => ({ site: SITE, platform_origin: ORIGIN, oauth: { url: ORIGIN }, ...over });
const json = (p) => JSON.parse(readFileSync(p, "utf8"));

/** Every file under `dir` → its bytes. */
function tree(dir) {
  const out = {};
  for (const e of readdirSync(dir, { recursive: true })) if (statSync(join(dir, e)).isFile()) out[e] = readFileSync(join(dir, e), "utf8");
  return out;
}

/** The login and network side is faked; the folder is real. */
function setup({ contexts = {}, verify = async () => IDENTITY, login = null, ...input } = {}) {
  const calls = [];
  const run = () =>
    runAgentSetup({
      dir: input.dir ?? join(tmp(), "site"),
      siteArg: "siteArg" in input ? input.siteArg : "shop",
      agentArg: "agentArg" in input ? input.agentArg : "codex",
      contextArg: input.contextArg ?? null,
      origin: ORIGIN,
      env: input.env ?? {},
      deps: {
        unattended: input.unattended ?? false,
        contexts: () => (calls.push(["contexts"]), contexts),
        verify: (name) => (calls.push(["verify", name]), verify(name)),
        login: async (a) => {
          calls.push(["login", a]);
          return login ? login(a) : { name: a.contextName ?? "shop", identity: IDENTITY };
        },
      },
    });
  return { calls, run };
}
const bind = (dir, local = { context: "shop" }, project = {}) => {
  mkdirSync(join(dir, ".blocofy"), { recursive: true });
  writeFileSync(join(dir, ".blocofy", "project.json"), JSON.stringify({ schema_version: 1, site_id: SITE.id, site_slug: "shop", platform_origin: ORIGIN, ...project }));
  if (local) writeFileSync(join(dir, ".blocofy", "local.json"), JSON.stringify(local));
  return dir;
};

test("no terminal: nothing is called or written", async () => {
  const dir = join(tmp(), "site");
  const s = setup({ dir, unattended: true });
  await assert.rejects(s.run(), { code: "AGENT_SETUP_UNATTENDED", exitCode: 1 });
  assert.deepEqual(s.calls, []);
  assert.equal(existsSync(dir), false);
});

test("--site and a known --agent are required", async () => {
  for (const bad of [{ siteArg: null }, { agentArg: null }, { agentArg: "vim" }]) {
    const s = setup(bad);
    await assert.rejects(s.run(), (e) => e.code === "USAGE" && e.exitCode === 1 && ["claude-code", "github-copilot", "codex", "gemini-cli", "cursor", "opencode", "amp", "windsurf"].every((a) => e.message.includes(a)));
    assert.deepEqual(s.calls, []);
  }
});

test("a new folder: bound to the site, the MCP address written, two ignore lines, no secret anywhere", async () => {
  const dir = join(tmp(), "site");
  const s = setup({ dir, contexts: { shop: cliLogin() } });
  const r = await s.run();
  assert.deepEqual(s.calls, [["contexts"], ["verify", "shop"]], "a verified login is used; no browser opens");
  assert.equal(r.bound, "new");
  assert.equal(r.context, "shop");
  assert.deepEqual(r.site, SITE);
  assert.deepEqual(r.mcp, { action: "create", path: join(dir, ".codex", "config.toml"), url: MCP });
  assert.equal(json(join(dir, ".blocofy", "project.json")).site_id, SITE.id);
  assert.equal(json(join(dir, ".blocofy", "local.json")).context, "shop");
  assert.ok(readFileSync(r.mcp.path, "utf8").includes(`url = "${MCP}"`));
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), ".blocofy/local.json\n.env.local\n");
  assert.deepEqual(r.warnings, []);
});

test("no login: one browser login for --site", async () => {
  const s = setup({ contexts: { other: cliLogin({ site: { id: "s2", slug: "other" } }) } });
  const r = await s.run();
  assert.deepEqual(s.calls, [["contexts"], ["login", { contextName: null, siteArg: "shop" }]]);
  assert.equal(r.context, "shop");
});

test("a login of another platform is not used", async () => {
  const s = setup({ contexts: { shop2: cliLogin({ oauth: { url: "https://staging.blocofy.test" } }) } });
  await s.run();
  assert.equal(s.calls[1][0], "login");
});

test("the site's name is taken by a pasted token: the browser login gets a name of its own", async () => {
  const s = setup({ contexts: { shop: { site: SITE, platform_origin: ORIGIN, dev: { url: "x" } } } });
  const r = await s.run();
  assert.deepEqual(s.calls[1], ["login", { contextName: "shop-login", siteArg: "shop" }]);
  assert.equal(r.context, "shop-login");
});

test("a dead login logs in again under the same context name", async () => {
  for (const dead of [
    Object.assign(new Error("x"), { code: "LOGIN_REQUIRED" }),
    Object.assign(new Error("x"), { code: "REAUTH_REQUIRED" }),
    new TargetError("TARGET_UNVERIFIED", "x", { reason: "HTTP 401 invalid_key" }),
  ]) {
    const s = setup({ contexts: { work: cliLogin() }, verify: async () => { throw dead; } });
    const r = await s.run();
    assert.deepEqual(s.calls.at(-1), ["login", { contextName: "work", siteArg: "shop" }]);
    assert.equal(r.context, "work");
  }
});

test("a failure that is not about the login is an error, not a new login", async () => {
  for (const reason of ["unreachable (timeout)", "HTTP 503", "HTTP 403 ip_not_allowed"]) {
    const dir = join(tmp(), "site");
    const s = setup({ dir, contexts: { shop: cliLogin() }, verify: async () => { throw new TargetError("TARGET_UNVERIFIED", "x", { reason }); } });
    await assert.rejects(s.run(), { code: "TARGET_UNVERIFIED" });
    assert.equal(s.calls.some(([c]) => c === "login"), false, reason);
    assert.equal(existsSync(dir), false);
  }
});

test("two contexts for the site: --context is asked for, and settles it", async () => {
  const contexts = { a: cliLogin(), b: cliLogin() };
  await assert.rejects(setup({ contexts }).run(), (e) => e.code === "TARGET_CONTEXT_REQUIRED" && /\ba\b.*\bb\b/.test(e.message));
  assert.equal((await setup({ contexts, contextArg: "b" }).run()).context, "b");
  assert.equal((await setup({ contexts, dir: bind(tmp(), { context: "a" }) }).run()).context, "a", "the folder's own choice stands");
});

test("--context of another site is refused", async () => {
  const s = setup({ contexts: { x: cliLogin({ site: { id: "s2", slug: "other" } }) }, contextArg: "x" });
  await assert.rejects(s.run(), { code: "TARGET_SITE_MISMATCH", exitCode: 3 });
  assert.deepEqual(s.calls, [["contexts"]]);
});

test("the folder is bound to another site: refused before a login or a write", async () => {
  const dir = bind(tmp(), { context: "o" }, { site_id: "s2", site_slug: "other" });
  const before = tree(dir);
  const s = setup({ dir });
  await assert.rejects(s.run(), { code: "TARGET_SITE_MISMATCH", exitCode: 3 });
  assert.equal(s.calls.some(([c]) => c === "login"), false);
  assert.deepEqual(tree(dir), before);
});

test("the verified site is what counts: same URL name, another id or platform → refused, nothing written", async () => {
  for (const project of [{ site_id: "s2" }, { platform_origin: "https://staging.blocofy.test" }]) {
    const dir = bind(tmp(), null, project);
    const before = tree(dir);
    await assert.rejects(setup({ dir, contexts: { shop: cliLogin() } }).run(), { code: "TARGET_SITE_MISMATCH", exitCode: 3 });
    assert.deepEqual(tree(dir), before);
  }
});

test("an MCP conflict, an unreadable file or a symlink: refused before the binding", async () => {
  const cases = [
    ['{"mcpServers":{"blocofy":{"url":"https://app.blocofy.com/mcp/other"}}}', "AGENT_CONFIG_CONFLICT"],
    ["{ // mine\n}", "AGENT_CONFIG_UNREADABLE"],
  ];
  for (const [text, code] of cases) {
    const dir = tmp();
    mkdirSync(join(dir, ".cursor"));
    writeFileSync(join(dir, ".cursor", "mcp.json"), text);
    const before = tree(dir);
    await assert.rejects(setup({ dir, agentArg: "cursor", contexts: { shop: cliLogin() } }).run(), (e) => e.code === code && e.exitCode === 1 && e.details.snippet.includes(MCP) && e.lines.join("\n").includes(MCP));
    assert.deepEqual(tree(dir), before);
  }
  const dir = tmp();
  symlinkSync(join(tmp(), "elsewhere"), join(dir, ".gitignore"));
  await assert.rejects(setup({ dir, contexts: { shop: cliLogin() } }).run(), { code: "AGENT_CONFIG_SYMLINK" });
  assert.deepEqual(readdirSync(dir), [".gitignore"]);
});

test("a second run changes nothing and keeps the saved work", async () => {
  const dir = bind(tmp(), { context: "shop", theme_work: { handle: "wk_x", site_id: SITE.id } });
  const s = { dir, contexts: { shop: cliLogin() } };
  await setup(s).run();
  const before = tree(dir);
  const r = await setup(s).run();
  assert.equal(r.bound, "kept");
  assert.equal(r.mcp.action, "same");
  assert.deepEqual(r.ignored, []);
  assert.deepEqual(tree(dir), before);
  assert.equal(json(join(dir, ".blocofy", "local.json")).theme_work.handle, "wk_x");
});

test("a fresh clone (project.json, no local.json) is completed", async () => {
  const dir = bind(tmp(), null);
  const project = readFileSync(join(dir, ".blocofy", "project.json"), "utf8");
  const r = await setup({ dir, contexts: { shop: cliLogin() } }).run();
  assert.equal(r.bound, "completed");
  assert.equal(readFileSync(join(dir, ".blocofy", "project.json"), "utf8"), project);
  assert.deepEqual(json(join(dir, ".blocofy", "local.json")), { context: "shop" });
});

test("another context for the same site changes only `context`", async () => {
  const work = { handle: "wk_x", site_id: SITE.id };
  const dir = bind(tmp(), { context: "gone", theme_work: work });
  await setup({ dir, contexts: { shop: cliLogin() } }).run();
  assert.deepEqual(json(join(dir, ".blocofy", "local.json")), { context: "shop", theme_work: work });
});

test("setLocalContext never writes through a symlink", () => {
  const dir = bind(tmp(), null);
  const out = join(tmp(), "real.json");
  writeFileSync(out, "{}");
  symlinkSync(out, join(dir, ".blocofy", "local.json"));
  assert.throws(() => setLocalContext(dir, "shop"), { code: "TARGET_BINDING_INVALID" });
  assert.equal(readFileSync(out, "utf8"), "{}");
});

test("old BLOCOFY_* names in the environment or .env.local are named, never their values", async () => {
  const dir = tmp();
  const text = "export BLOCOFY_API_TOKEN=CANARY2\n# BLOCOFY_URL=x\nOTHER=1\n";
  writeFileSync(join(dir, ".env.local"), text);
  const r = await setup({ dir, contexts: { shop: cliLogin() }, env: { BLOCOFY_TOKEN: "CANARY1", BLOCOFY_CLI_TOKEN: "" } }).run();
  const w = r.warnings.join("\n");
  assert.match(w, /BLOCOFY_TOKEN/);
  assert.match(w, /BLOCOFY_API_TOKEN/);
  assert.doesNotMatch(w, /CANARY|BLOCOFY_URL|BLOCOFY_CLI_TOKEN/);
  assert.equal(readFileSync(join(dir, ".env.local"), "utf8"), text);
});

test("the report names the next steps of the chosen agent", async () => {
  const claude = await setup({ agentArg: "claude" }).run();
  assert.equal(claude.agent, "claude-code");
  assert.equal(claude.skill_command, "claude plugin marketplace add Blocofy/blocofy-agency-kit && claude plugin install agency-kit@blocofy");
  assert.match(claude.login_step, /\/mcp/);
  const codex = await setup().run();
  assert.equal(codex.skill_command, "npx skills add Blocofy/blocofy-agency-kit --skill '*' -a codex -g -y");
  assert.match(codex.login_step, /güven.*codex mcp login blocofy/s, "Codex reads the project file only in a trusted folder");
  const amp = await setup({ agentArg: "amp" }).run();
  assert.match(amp.login_step, /amp mcp approve blocofy/, "Amp runs a workspace server only after this approval");
  const devin = await setup({ agentArg: "devin" }).run();
  assert.deepEqual(devin.mcp, { action: "none", path: null, url: MCP });
});

function cli(home, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: home, env: { PATH: process.env.PATH, HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end();
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("the command: without a terminal it exits 1 and creates nothing; --help prints help", async () => {
  const home = tmp();
  const r = await cli(home, ["agent", "setup", "x", "--site", "shop", "--agent", "codex", "--json"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /AGENT_SETUP_UNATTENDED/);
  assert.equal(existsSync(join(home, "x")), false);
  const h = await cli(home, ["agent", "setup", "--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /blocofy agent setup \[dir\] --site/);
});
