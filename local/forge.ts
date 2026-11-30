import { createForge, parseChangeUrl, type ChangeRef, type ForgeClient, type ForgeType } from "../src/forge/index.js";
import { forgeUrl, loadConfig, saveConfig } from "./config/config.js";
import { getSecret } from "./config/secrets.js";
import { bareHost } from "./paths.js";

/**
 * Env tokens are bound to the host they were issued for: GITLAB_API_TOKEN only for
 * CI_SERVER_URL's host, GITHUB_TOKEN/GH_TOKEN only for github.com. Never hand one host's token
 * to another: "github" is detected from the URL's path shape, so any host can claim it, and
 * a pasted https://evil.example/a/b/pull/1 must not receive the github.com token. A GitHub
 * Enterprise host needs its own `forge:<host>` secret.
 */
function envToken(type: ForgeType, host: string, env: NodeJS.ProcessEnv): string | undefined {
  if (type === "gitlab") return env.CI_SERVER_URL && bareHost(env.CI_SERVER_URL) === host ? env.GITLAB_API_TOKEN : undefined;
  return host === "github.com" ? env.GITHUB_TOKEN || env.GH_TOKEN || undefined : undefined;
}

/** Saved secret first, then the env token bound to this host (if any). */
export function forgeToken(host: string, type: ForgeType, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return getSecret(`forge:${host}`) ?? envToken(type, host, env);
}

/** A client for `host`. `typeHint` (from a parsed URL) lets a new host work without prior setup; its type is then saved. */
export function forgeFor(hostOrUrl: string, typeHint?: ForgeType, env: NodeJS.ProcessEnv = process.env): ForgeClient {
  const host = bareHost(hostOrUrl);
  const config = loadConfig();
  const saved = config.forges.find((f) => f.host === host);
  const ciHost = env.CI_SERVER_URL ? bareHost(env.CI_SERVER_URL) : undefined;
  const type = saved?.type ?? typeHint ?? (host === "github.com" ? "github" : host === ciHost ? "gitlab" : undefined);
  if (!type) throw new Error(`Unknown git host ${host} — pass a full MR/PR URL so its type can be detected.`);

  const token = forgeToken(host, type, env);
  if (!token) throw new Error(`No token for ${host}. Save one with \`yolont config set-secret forge:${host}\`${host === "github.com" ? " (or set GITHUB_TOKEN)" : ""}.`);

  if (!saved) {
    // Remember host→type only; tokens are never saved implicitly.
    config.forges.push({ host, type });
    config.defaultForge ??= host;
    saveConfig(config);
  }
  const url = saved ? forgeUrl(saved) : host === ciHost ? env.CI_SERVER_URL : undefined;
  return createForge({ type, host, url, token });
}

/** The forge `<project-id> <mr-iid>` style commands use: config default, else CI_SERVER_URL. */
export function defaultForgeHost(env: NodeJS.ProcessEnv = process.env): string {
  const host = loadConfig().defaultForge ?? (env.CI_SERVER_URL ? bareHost(env.CI_SERVER_URL) : undefined);
  if (!host) throw new Error("No default git host — use an MR/PR URL, or run `yolont config import-env`.");
  return host;
}

/** Parses an MR/PR URL, honoring configured GitLab sub-path installs. */
export function parseChange(url: string): ChangeRef | null {
  return parseChangeUrl(url, loadConfig().forges.filter((f) => f.type === "gitlab" && f.url).map(forgeUrl));
}
