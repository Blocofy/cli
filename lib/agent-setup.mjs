import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { AGENTS, planIgnoreLines, planMcpFile, resolveAgent, writePlanned } from "./agent-config.mjs";
import { TargetError, compareOrigin, findBinding, writeBinding } from "./target.mjs";
import { setLocalContext } from "./theme-work.mjs";

/**
 * `blocofy agent setup`: bind a folder to one site and give a coding agent the site's MCP address, without a key.
 * Every check runs before the first write, so a refused setup leaves the folder as it was. It starts no work,
 * publishes nothing, and never says the agent is connected: the agent signs in itself, in the browser.
 */
export const AGENT_SETUP_USAGE = "blocofy agent setup [dir] --site <handle|slug> --agent <agent> [--context <name>] [--api-url <url>] [--no-browser] [--insecure-storage]";
const KIT = "Blocofy/blocofy-agency-kit";
/** What older setups exported for agents; the CLI's own env credentials are among them and would override the login. */
const OLD_ENV = ["BLOCOFY_URL", "BLOCOFY_TOKEN", "BLOCOFY_CLI_TOKEN", "BLOCOFY_API_TOKEN", "BLOCOFY_API_KEY", "BLOCOFY_CONTEXT"];

const siteMatches = (site, arg) => String(site?.id) === String(arg) || (site?.slug != null && site.slug === arg);
const siteName = (site) => site.slug ?? site.id;
const refuse = (code, message, { lines, exitCode = 1, ...details } = {}) => Object.assign(new TargetError(code, message, details, exitCode), lines ? { lines } : {});

/** A saved login that cannot be used any more, as opposed to a platform that cannot be reached. */
const loginIsDead = (error) => ["LOGIN_REQUIRED", "REAUTH_REQUIRED"].includes(error?.code) || (error?.code === "TARGET_UNVERIFIED" && /^HTTP 401\b/.test(error.details?.reason ?? ""));

/** The browser login to use: `{ name }` of a saved one, else `{ loginAs }` (the name for a new one; null = the site's). */
function chooseLogin({ contexts, siteArg, contextArg, localContext, origin }) {
  const named = contextArg ? contexts[contextArg] : null;
  if (named?.site && !siteMatches(named.site, siteArg)) {
    throw refuse("TARGET_SITE_MISMATCH", `Context "${contextArg}" is for site ${siteName(named.site)}, not ${siteArg}. Nothing was sent or written.`, { exitCode: 3, context: contextArg });
  }
  const usable = Object.keys(contexts).filter((n) => contexts[n].oauth?.url === origin && siteMatches(contexts[n].site, siteArg));
  if (contextArg) return usable.includes(contextArg) ? { name: contextArg } : { loginAs: contextArg };
  if (usable.includes(localContext)) return { name: localContext };
  if (usable.length > 1) {
    throw refuse("TARGET_CONTEXT_REQUIRED", `Several saved logins are for ${siteArg}: ${usable.join(", ")}. Nothing was written. Choose one with --context <name>.`, { candidates: usable });
  }
  if (usable.length) return { name: usable[0] };
  // A context with a pasted token often has the site's name; the browser login needs a name of its own.
  const base = Object.values(contexts).find((c) => siteMatches(c.site, siteArg))?.site.slug ?? siteArg;
  return { loginAs: contexts[base] ? `${base}-login` : null };
}

function oldNames(dir, env) {
  let file = "";
  try {
    file = readFileSync(join(dir, ".env.local"), "utf8");
  } catch {
    /* no such file (or not readable): nothing to name */
  }
  const warnings = [];
  const inEnv = OLD_ENV.filter((n) => env[n]);
  const inFile = OLD_ENV.filter((n) => new RegExp(`^\\s*(?:export\\s+)?${n}\\s*=`, "m").test(file));
  if (inEnv.length) warnings.push(`Bu terminalde eski ayarlar yüklü: ${inEnv.join(", ")}. Tarayıcı girişiyle çakışabilirler; yeni bir terminal açın ve bunları yüklemeyin.`);
  if (inFile.length) warnings.push(`.env.local içinde eski ayarlar var: ${inFile.join(", ")}. Artık gerekmiyorlar; dosyayı terminale yüklemeyin, kullanmadığınız anahtarları panelden kapatın.`);
  return warnings;
}

/** `deps`: `unattended`, `contexts()`, `verify(name)` → identity, `login({ contextName, siteArg })` → `{ name, identity }`. */
export async function runAgentSetup({ dir, siteArg, agentArg, contextArg = null, origin, env, deps }) {
  if (deps.unattended) {
    throw refuse("AGENT_SETUP_UNATTENDED", "Agent setup needs an interactive terminal: it may open the browser for the login. Nothing was sent or written.", {
      lines: ["Bu komut tarayıcıda onayınızı isteyebilir, bu yüzden kendi terminalinizde çalıştırılmalıdır. Hiçbir şey gönderilmedi, hiçbir dosya yazılmadı."],
    });
  }
  const agent = resolveAgent(agentArg);
  if (!siteArg || !agent) throw refuse("USAGE", `Usage: ${AGENT_SETUP_USAGE}\n  Agents: ${Object.keys(AGENTS).join(", ")}. Nothing was sent or written.`);

  const own = existsSync(join(dir, ".blocofy", "project.json")) ? findBinding(dir) : null;
  const otherSite = (site) =>
    refuse("TARGET_SITE_MISMATCH", `${dir} is bound to site ${own.project.site_slug ?? own.project.site_id}, not ${site}. Nothing was written. Use another folder.`, { exitCode: 3, dir, binding_site_id: own.project.site_id });
  if (own && !siteMatches({ id: own.project.site_id, slug: own.project.site_slug }, siteArg)) throw otherSite(siteArg);

  const chosen = chooseLogin({ contexts: deps.contexts(), siteArg, contextArg, localContext: own?.localContext, origin });
  let name = chosen.name;
  let identity = null;
  if (name) {
    try {
      identity = await deps.verify(name);
    } catch (error) {
      if (!loginIsDead(error)) throw error;
    }
  }
  if (!identity) ({ name, identity } = await deps.login({ contextName: name ?? chosen.loginAs, siteArg }));
  const { site, platformOrigin } = identity;
  if (own && (String(own.project.site_id) !== String(site.id) || !["match", "upgrade"].includes(compareOrigin(own.project.platform_origin, platformOrigin)))) throw otherSite(siteName(site));
  if (!site.slug) throw refuse("TARGET_UNVERIFIED", "The platform did not report the site's URL name, so its MCP address is not known. Nothing was written.");

  const url = `${origin}/mcp/${encodeURIComponent(site.slug)}`;
  const mcp = planMcpFile({ dir, agent, url });
  if (mcp.action === "conflict" || mcp.action === "unreadable") {
    const conflict = mcp.action === "conflict";
    throw refuse(conflict ? "AGENT_CONFIG_CONFLICT" : "AGENT_CONFIG_UNREADABLE", conflict ? `${mcp.path} already has another "blocofy" server: ${mcp.current}. Nothing was written.` : `${mcp.path} cannot be edited safely (comments, or a form this command does not know). Nothing was written.`, {
      path: mcp.path,
      snippet: mcp.snippet,
      lines: [
        conflict ? `${mcp.path} içinde başka bir "blocofy" bağlantısı var: ${mcp.current}. Hiçbir dosya yazılmadı.` : `${mcp.path} güvenle düzenlenemiyor (yorum satırı ya da tanınmayan bir biçim var). Hiçbir dosya yazılmadı.`,
        conflict ? "  Eski kaydı silip komutu yeniden çalıştırın ya da kaydı şununla değiştirin:" : "  Şu kaydı dosyaya kendiniz ekleyin, sonra komutu yeniden çalıştırın:",
        ...mcp.snippet.trimEnd().split("\n").map((l) => `    ${l}`),
      ],
    });
  }
  const ignore = planIgnoreLines(dir, [".blocofy/local.json", ".env.local"]);

  // Every check has passed; from here on files are written.
  const bound = !own ? "new" : own.localContext === name ? "kept" : "completed";
  if (bound === "new") writeBinding(dir, { site, platformOrigin, contextName: name });
  if (bound === "completed") setLocalContext(dir, name);
  writePlanned(mcp);
  writePlanned(ignore);

  return {
    site,
    context: name,
    dir,
    agent,
    bound,
    mcp: { action: mcp.action, path: mcp.path, url },
    ignored: ignore.added,
    skill_command: agent === "claude-code" ? `claude plugin marketplace add ${KIT} && claude plugin install agency-kit@blocofy` : `npx skills add ${KIT} --skill '*' -a ${agent} -g -y`,
    login_step: AGENTS[agent].login,
    warnings: oldNames(dir, env),
  };
}
