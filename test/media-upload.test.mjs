import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

/** `blocofy media upload`: local files → the site's media library, one independent request per file. */

const BIN = fileURLToPath(new URL("../bin/blocofy.mjs", import.meta.url));
const SITE = { id: "s7k2p9", slug: "shop", name: "Shop", domain: null };
const TOKEN = "blcf_ct_mediaCANARY.sig";
const dirs = [];
const uploads = [];
let accepted = TOKEN;
let expiring = false;
let origin;
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const json = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.url === "/token") {
    accepted = "blcf_ct_renewed.sig";
    return json(200, { access_token: accepted, refresh_token: "blcf_rt_y", token_type: "Bearer", expires_in: 600 });
  }
  if (req.headers.authorization !== `Bearer ${accepted}`) return json(401, { error: { code: "invalid_key", message: "x" } });
  if (req.url === "/api/v1/ping") return json(200, { ok: true, site: SITE, platform_origin: origin, profile: { id: "theme-dev", version: 1 }, audience: "cli" });
  if (req.url === "/api/dev/whoami") return json(200, { site: SITE, platform_origin: origin, liveThemeId: "tLIVE" });
  if (req.url === "/api/v1/media" && req.method === "POST") {
    const filename = /filename="([^"]+)"/.exec(raw)[1];
    uploads.push({ filename, key: req.headers["idempotency-key"], mime: /Content-Type: (\S+)/i.exec(raw)[1], alt: /name="alt"\r\n\r\n([^\r]*)/.exec(raw)?.[1] });
    if (expiring) {
      accepted = "none";
      await new Promise((r) => setTimeout(r, 4000));
    }
    if (filename === "bad.png") return json(422, { error: { code: "validation_failed", message: "Desteklenmeyen dosya." } });
    return json(201, { file: { id: `f${uploads.length}`, url: `https://cdn.test/${uploads.length}/${filename}` } });
  }
  return json(404, { error: { code: "not_found", message: "?" } });
});
before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

function project({ bound = true, files = {}, ttl = 600_000 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "media-home-"));
  const proj = mkdtempSync(join(tmpdir(), "media-proj-"));
  dirs.push(home, proj);
  mkdirSync(join(home, ".blocofy"), { mode: 0o700 });
  const oauth = { url: origin, issuer: origin, client_id: "blocofy-cli", token_endpoint: `${origin}/token`, revocation_endpoint: null, dev_url: origin, profile: { id: "theme-dev", version: 1 }, secret: { store: "file" } };
  writeFileSync(join(home, ".blocofy", "credentials.json"), JSON.stringify({ schema_version: 2, current_context: "shop", contexts: { shop: { platform_origin: origin, site: SITE, oauth, verified_at: null } } }), { mode: 0o600 });
  writeFileSync(join(home, ".blocofy", "secrets.json"), JSON.stringify({ shop: { oauth_tokens: JSON.stringify({ access_token: TOKEN, refresh_token: "blcf_rt_x", expires_at: Date.now() + ttl }) } }), { mode: 0o600 });
  if (bound) {
    mkdirSync(join(proj, ".blocofy"));
    writeFileSync(join(proj, ".blocofy", "project.json"), JSON.stringify({ schema_version: 1, site_id: SITE.id, site_slug: "shop", platform_origin: origin }));
    writeFileSync(join(proj, ".blocofy", "local.json"), JSON.stringify({ context: "shop" }));
  }
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(proj, rel)), { recursive: true });
    writeFileSync(join(proj, rel), text);
  }
  return { home, proj };
}

function run({ home, proj }, args) {
  uploads.length = 0;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "media", "upload", ...args], { cwd: proj, env: { PATH: process.env.PATH, HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end();
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("one request per file, each with its own key; path and address are printed", async () => {
  const p = project({ files: { "a/logo.svg": "<svg/>", "b/logo.svg": "<svg></svg>" } });
  const r = await run(p, ["a/logo.svg", "b/logo.svg"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(uploads.map((u) => [u.filename, u.mime]), [["logo.svg", "image/svg+xml"], ["logo.svg", "image/svg+xml"]]);
  assert.match(uploads[0].key, /^[0-9a-f-]{36}$/);
  assert.notEqual(uploads[0].key, uploads[1].key);
  for (const text of ["a/logo.svg", "https://cdn.test/1/logo.svg", "b/logo.svg", "https://cdn.test/2/logo.svg"]) assert.ok(r.stdout.includes(text), text);
});

test("a failed file does not stop the others and the exit code is 1", async () => {
  const p = project({ files: { "ok.png": "1", "bad.png": "2", "folder/x": "3", "last.webp": "4" } });
  const r = await run(p, ["ok.png", "missing.png", "bad.png", "folder", "last.webp", "--json"]);
  assert.equal(r.code, 1);
  const { files } = JSON.parse(r.stdout);
  assert.deepEqual(files.map((f) => [f.path, f.ok]), [["ok.png", true], ["missing.png", false], ["bad.png", false], ["folder", false], ["last.webp", true]]);
  assert.deepEqual(files[0], { path: "ok.png", ok: true, id: "f1", url: "https://cdn.test/1/ok.png" });
  assert.equal(files[1].error.code, "file_not_found");
  assert.deepEqual(files[2].error, { code: "validation_failed", message: "Desteklenmeyen dosya." });
  assert.equal(files[3].error.code, "file_not_found");
  assert.deepEqual(uploads.map((u) => u.filename), ["ok.png", "bad.png", "last.webp"]);
});

test("a login that runs out between two files is renewed", async () => {
  const p = project({ files: { "a.png": "1", "b.png": "2" }, ttl: 63_000 });
  expiring = true;
  const r = await run(p, ["a.png", "b.png"]);
  expiring = false;
  accepted = TOKEN;
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(uploads.map((u) => u.filename), ["a.png", "b.png"]);
});

test("--alt describes one file; with more than one it is refused before any request", async () => {
  const p = project({ files: { "a.png": "1", "b.png": "2" } });
  let r = await run(p, ["a.png", "--alt", "Mağaza girişi"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(uploads[0].alt, "Mağaza girişi");
  r = await run(p, ["a.png", "b.png", "--alt", "x"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /USAGE/);
  assert.deepEqual(uploads, []);
});

test("no file, or an unbound folder, is refused", async () => {
  assert.match((await run(project(), [])).stderr, /USAGE/);
  const r = await run(project({ bound: false, files: { "a.png": "1" } }), ["a.png"]);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /TARGET_BINDING_REQUIRED/);
  assert.deepEqual(uploads, []);
});

test("--help says the file is public at once", async () => {
  const r = await run(project(), ["--help"]);
  assert.match(r.stdout, /blocofy media upload <file…>/);
  assert.match(r.stdout, /public at once/);
});
