import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirm, intro, isCancel, log, note, outro, password, select, spinner, text } from "@clack/prompts";
import pc from "picocolors";
import { changeLabel, createForge, parseGitAddress, probeForgeType, type ForgeClient, type ForgeType, type GitAddress } from "../../src/forge/index.js";
import { configFilledKeys, forgeUrl, LLM_ENV_KEYS, loadConfig, reapplyConfigToEnv, saveConfig, type LlmProfile } from "../config/config.js";
import { getSecret, maskSecret, secretBackend, setSecret } from "../config/secrets.js";
import { forgeToken } from "../forge.js";
import { createLlmProvider, type LlmEnv } from "../../src/llm/index.js";
import {
  CONVENTIONS_MAX_LINES,
  currentConventions,
  detectStack,
  dirTree,
  forgeSource,
  generateConventions,
  lineCount,
  localSource,
  pickFiles,
  readSections,
  saveConventions,
  scrubPrompt,
  suggestConventions,
  type CrawlSource,
} from "../conventions/generate.js";
import { remoteProjectPath } from "../conventions/resolve.js";
import { currentZones, draftZones, renderZonesYaml, saveZones, skipZones } from "../zones/generate.js";
import { ZonesError } from "../../src/zones/zones.js";
import { DEFAULT_RUBRIC_PATH } from "../paths.js";
import { runInteractiveReview } from "../review/interactiveReview.js";
import { currentWeights, missingSteps, normalizeWeights, presetFits, saveWeights, testForge, testLlmProfile, tokenHelpUrl, WEIGHT_PRESETS, type Step } from "./state.js";

class Cancelled extends Error {}

/** Unwraps a clack answer; Ctrl-C anywhere ends the wizard cleanly. */
async function ask<T>(prompt: Promise<T | symbol>): Promise<T> {
  const v = await prompt;
  if (isCancel(v)) throw new Cancelled();
  return v as T;
}

const sum = (w: Record<string, number>) => Object.values(w).reduce((a, b) => a + b, 0);

function originAddress(): string | undefined {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

const gitlabBases = () => loadConfig().forges.filter((f) => f.type === "gitlab" && f.url).map(forgeUrl);

export interface SetupOptions {
  /** MR/PR URL or git address; defaults to this checkout's origin. */
  address?: string;
  /** Only these steps, each shown as keep/change (`setup --step`). Default: whatever is missing. */
  steps?: Step[];
  /** `setup` with no --step: walk every step as keep/change. */
  all?: boolean;
  /** Finish with the review picker (bare `ethos`). */
  review?: boolean;
  /** `conventions generate --repo <path>`: crawl this checkout instead of cwd. */
  repo?: string;
  /** `conventions generate|edit`: skip keep/change and go straight to it. */
  conventions?: "generate" | "edit";
  /** `zones generate|edit`: same, for zones. */
  zones?: "generate" | "edit";
}

/**
 * `ethos` / `ethos setup`. Bare `ethos` asks only for what's missing, then picks a PR to
 * review, so a configured machine goes straight to the picker. Every step shows the saved
 * value first, so re-running is cheap.
 */
export async function runSetup(opts: SetupOptions): Promise<void> {
  intro(opts.review ? "Ethos" : "Ethos setup");
  try {
    const forceAll = !!opts.all;
    const wants = (s: Step, missing: Step[]) => forceAll || opts.steps?.includes(s) || (!opts.steps && missing.includes(s));

    // LLM profiles are global: `setup --step llm` needs no project, so don't make it touch the forge.
    const needsProject = opts.review || forceAll || !opts.steps || opts.steps.some((s) => s !== "llm");
    if (!needsProject) {
      await llmStep(true);
      outro("Setup saved.");
      return;
    }

    const raw = opts.address ?? originAddress();
    let address = parseAddress(raw);
    const missing = missingSteps({ host: address?.host, projectPath: address?.projectPath });
    const { forge, address: addr } = await forgeStep(address, raw, wants("forge", missing) || !address);
    address = addr;

    const missingNow = missingSteps({ host: address.host, projectPath: address.projectPath });
    if (wants("llm", missingNow)) await llmStep(forceAll || !!opts.steps?.includes("llm"));
    if (wants("conventions", missingNow)) await conventionsStep(forge, address, forceAll || !!opts.steps?.includes("conventions"), opts);
    if (wants("zones", missingNow)) await zonesStep(forge, address, forceAll || !!opts.steps?.includes("zones"), opts);
    if (wants("weights", missingNow)) await weightsStep(address.host, address.projectPath, forceAll || !!opts.steps?.includes("weights"));

    if (!opts.review) {
      outro("Setup saved.");
      return;
    }
    const mrIid = address.ref?.number ?? (await pickChange(forge, address.projectPath));
    if (mrIid === null) {
      outro("Nothing to review.");
      return;
    }
    await runInteractiveReview({ forge, project: address.projectPath, mrIid });
  } catch (err) {
    if (err instanceof Cancelled) {
      outro("Cancelled.");
      return;
    }
    throw err;
  }
}

function parseAddress(s: string | undefined): GitAddress | null {
  if (!s?.trim()) return null;
  // "github.com/owner/repo" pasted without a scheme
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s.trim()) || s.includes("@") ? s : `https://${s.trim()}`;
  return parseGitAddress(withScheme, gitlabBases());
}

// ---- step 1: forge ----

async function forgeStep(detected: GitAddress | null, raw: string | undefined, change: boolean): Promise<{ forge: ForgeClient; address: GitAddress }> {
  let address = detected;
  let last = raw ?? "";
  for (;;) {
    if (!address || change) {
      const input = await ask(
        text({
          message: "Git address or MR/PR URL",
          placeholder: "https://github.com/owner/repo/pull/12  ·  git@gitlab.com:group/project.git",
          initialValue: last,
          validate: (v) => (parseAddress(v ?? "") ? undefined : "Not a git address or MR/PR URL"),
        }),
      );
      last = input;
      address = parseAddress(input)!;
    }
    const config = loadConfig();
    const saved = config.forges.find((f) => f.host === address!.host);

    let type: ForgeType | null = saved?.type ?? address.ref?.type ?? null;
    if (!type) {
      const s = spinner();
      s.start(`Detecting what runs on ${address.host}`);
      type = await probeForgeType(address.host);
      s.stop(type ? `${address.host} is ${type === "github" ? "GitHub" : "GitLab"}` : `Couldn't tell what ${address.host} is`);
      type ??= await ask(select<ForgeType>({ message: `Is ${address.host} GitLab or GitHub?`, options: [{ value: "gitlab", label: "GitLab" }, { value: "github", label: "GitHub" }] }));
    }

    let token = forgeToken(address.host, type);
    let isNew = false;
    if (token && change) {
      const keep = await ask(select({ message: `Token for ${address.host}`, options: [{ value: true, label: `Keep ${maskSecret(token)}` }, { value: false, label: "Enter a new one" }] }));
      if (!keep) token = undefined;
    }
    if (!token) {
      note(`${tokenHelpUrl(type, address.host, saved ? forgeUrl(saved) : undefined)}\n${type === "github" ? "Scope: repo (or fine-grained: Pull requests + Issues read/write, Contents + Actions read)" : "Scope: api"}`, "Create a token");
      token = (await ask(password({ message: `Token for ${address.host}`, validate: (v) => (v?.trim() ? undefined : "Required") }))).trim();
      isNew = true;
    }

    const forge = createForge({ type, host: address.host, url: saved ? forgeUrl(saved) : undefined, token });
    const s = spinner();
    s.start(`Checking access to ${address.projectPath}`);
    try {
      const ok = await testForge(forge, address.projectPath);
      s.stop(`Signed in as ${pc.bold(ok.username)} · ${ok.pathWithNamespace}`);
    } catch (err) {
      s.stop(pc.red(`Check failed: ${(err as Error).message}`));
      const next = await ask(
        select({
          message: "What now?",
          options: [
            { value: "retry", label: "Enter a different address or token" },
            { value: "save", label: "Save anyway (e.g. VPN is down right now)" },
          ],
        }),
      );
      if (next === "retry") {
        change = true;
        continue;
      }
    }

    if (isNew) setSecret(`forge:${address.host}`, token);
    if (!saved) config.forges.push({ host: address.host, type });
    config.defaultForge ??= address.host;
    saveConfig(config);
    if (isNew) log.success(`Token saved to ${secretBackend()}.`);
    return { forge, address };
  }
}

// ---- step 4: LLM profile ----

interface ProviderPreset {
  label: string;
  provider: LlmProfile["provider"];
  name: string;
  baseUrl?: string;
  model?: string;
  hint?: string;
}

// Models aren't guessed for gateways whose catalog we don't track — the user types the id.
const PROVIDER_PRESETS: ProviderPreset[] = [
  { label: "Anthropic (Claude API)", provider: "anthropic", name: "anthropic", model: "claude-opus-5-5", hint: "or claude-sonnet-5-5 — cheaper" },
  { label: "OpenCode Zen", provider: "openai-compatible", name: "opencode-zen", baseUrl: "https://opencode.ai/zen/v1", model: "deepseek-v4-flash-free", hint: "has a free tier" },
  { label: "OpenRouter", provider: "openai-compatible", name: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
  { label: "OpenAI", provider: "openai-compatible", name: "openai", baseUrl: "https://api.openai.com/v1" },
  { label: "Other OpenAI-compatible gateway", provider: "openai-compatible", name: "gateway" },
  { label: "Ollama (local, offline)", provider: "ollama", name: "ollama", baseUrl: "http://localhost:11434", model: "qwen2.5-coder", hint: "no key" },
];

async function llmStep(change: boolean): Promise<void> {
  const config = loadConfig();
  const shellKey = LLM_ENV_KEYS.find((k) => process.env[k] && !configFilledKeys().includes(k));
  if (shellKey) log.warn(`${shellKey} is set in your shell — it overrides the saved LLM profile.`);

  if (config.llmProfiles.length > 0) {
    const choice = await ask(
      select({
        message: "LLM for reviews",
        initialValue: config.defaultLlmProfile ?? config.llmProfiles[0]!.name,
        options: [
          ...config.llmProfiles.map((p) => ({
            value: p.name,
            label: `${p.name} · ${p.model}`,
            hint: `${p.provider}${p.name === config.defaultLlmProfile ? " · current" : ""}${p.provider !== "ollama" && !getSecret(`llm:${p.name}`) ? " · no key!" : ""}`,
          })),
          { value: "__add", label: "Add a new one" },
        ],
      }),
    );
    if (choice !== "__add") {
      const profile = config.llmProfiles.find((p) => p.name === choice)!;
      if (profile.provider !== "ollama" && !getSecret(`llm:${choice}`)) {
        const key = (await ask(password({ message: `API key for '${choice}' (none saved)`, validate: (v) => (v?.trim() ? undefined : "Required") }))).trim();
        await testOrConfirm(profile, key);
        setSecret(`llm:${choice}`, key);
      }
      config.defaultLlmProfile = choice;
      saveConfig(config);
      reapplyConfigToEnv();
      if (change) log.success(`Using '${choice}'.`);
      return;
    }
  }

  const preset = await ask(select({ message: "LLM provider", options: PROVIDER_PRESETS.map((p, i) => ({ value: i, label: p.label, hint: p.hint })) })).then((i) => PROVIDER_PRESETS[i]!);
  let baseUrl = preset.baseUrl;
  let model = preset.model;
  let key: string | undefined;
  for (;;) {
    if (preset.provider !== "anthropic" && (!preset.baseUrl || preset.provider === "ollama")) {
      baseUrl = await ask(text({ message: "Base URL", placeholder: "https://gateway.example.com/v1", initialValue: baseUrl ?? "", validate: (v) => (/^https?:\/\/\S+$/.test(v ?? "") ? undefined : "An http(s) URL") }));
    }
    model = await ask(text({ message: "Model id", initialValue: model ?? "", validate: (v) => (v?.trim() ? undefined : "Required") }));
    if (preset.provider !== "ollama") {
      key = (await ask(password({ message: `API key for ${preset.label}`, validate: (v) => (v?.trim() ? undefined : "Required") }))).trim();
    }

    const s = spinner();
    s.start(`Test call to ${model}`);
    try {
      await testLlmProfile({ provider: preset.provider, model, baseUrl }, key);
      s.stop(`${model} answered in the review format.`);
      break;
    } catch (err) {
      s.stop(pc.red(`Test failed: ${(err as Error).message}`));
      const next = await ask(select({ message: "What now?", options: [{ value: "retry", label: "Change model / URL / key" }, { value: "save", label: "Save anyway" }] }));
      if (next === "save") break;
    }
  }

  const fresh = loadConfig();
  const taken = new Set(fresh.llmProfiles.map((p) => p.name));
  const name = await ask(
    text({
      message: "Name this profile",
      initialValue: taken.has(preset.name) ? `${preset.name}-${model.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}` : preset.name,
      validate: (v) => (/^[a-z0-9][a-z0-9._-]*$/i.test(v ?? "") ? undefined : "Letters, digits, . _ -"),
    }),
  );
  fresh.llmProfiles = [...fresh.llmProfiles.filter((p) => p.name !== name), { name, provider: preset.provider, model, ...(baseUrl && { baseUrl }) }];
  fresh.defaultLlmProfile = name;
  saveConfig(fresh);
  if (key) setSecret(`llm:${name}`, key);
  reapplyConfigToEnv();
  log.success(`Profile '${name}' saved and set as default${key ? ` (key in ${secretBackend()})` : ""}.`);
}

/** Test a saved profile's new key; on failure the user can still save it. */
async function testOrConfirm(profile: Pick<LlmProfile, "provider" | "model" | "baseUrl">, key: string): Promise<void> {
  const s = spinner();
  s.start(`Test call to ${profile.model}`);
  try {
    await testLlmProfile(profile, key);
    s.stop(`${profile.model} answered in the review format.`);
  } catch (err) {
    s.stop(pc.red(`Test failed: ${(err as Error).message}`));
    if (!(await ask(select({ message: "Save the key anyway?", options: [{ value: true, label: "Yes" }, { value: false, label: "No, cancel" }] })))) throw new Cancelled();
  }
}

// ---- step 2: conventions ----

const gitOut = (args: string[]) => {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

/** VISUAL/EDITOR may carry args ("code -w"), hence the shell. Returns the edited text. */
function editInEditor(initial: string, name = "conventions.md"): string {
  const dir = mkdtempSync(join(tmpdir(), "ethos-edit-"));
  const file = join(dir, name);
  try {
    writeFileSync(file, initial);
    const editor = process.env.VISUAL || process.env.EDITOR || "vi";
    const r = spawnSync(`${editor} "${file}"`, { stdio: "inherit", shell: true });
    if (r.status !== 0) log.warn(`${editor} exited with ${r.status ?? r.signal}; keeping what was saved.`);
    return readFileSync(file, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function llmOrNull() {
  try {
    return createLlmProvider(process.env as LlmEnv);
  } catch {
    return null;
  }
}

interface ProjectLook {
  source: CrawlSource | null;
  files: string[];
  /** Local checkout dir, when the crawl is from one. */
  local: string | null;
  stack: string[];
}
const looks = new Map<string, Promise<ProjectLook>>();

/** File list + stack from --repo, the cwd checkout (origin must match), else the forge's default branch. Once per run. */
function lookAtProject(forge: ForgeClient, address: GitAddress, opts: SetupOptions): Promise<ProjectLook> {
  const key = `${address.host}/${address.projectPath}/${opts.repo ?? ""}`;
  if (!looks.has(key)) looks.set(key, doLook(forge, address, opts));
  return looks.get(key)!;
}

async function doLook(forge: ForgeClient, { projectPath }: GitAddress, opts: SetupOptions): Promise<ProjectLook> {
  const top = opts.repo ?? gitOut(["rev-parse", "--show-toplevel"]);
  const topOrigin = top ? gitOut(["-C", top, "remote", "get-url", "origin"]) : null;
  const matches = !!topOrigin && remoteProjectPath(topOrigin) === projectPath.toLowerCase();
  const local = top && (opts.repo || matches) ? top : null;
  if (opts.repo && !matches) log.warn(`${opts.repo} doesn't look like a checkout of ${projectPath} (origin: ${topOrigin ?? "none"}). What's drafted from it may not fit.`);

  const s = spinner();
  s.start("Looking at the project");
  let source: CrawlSource | null = local ? localSource(local) : null;
  let files: string[] = [];
  try {
    if (!source) {
      const p = await forge.getProject(projectPath);
      source = forgeSource(forge, p.id, p.defaultBranch);
    }
    files = await source.files();
  } catch (err) {
    s.stop(pc.yellow(`Couldn't list the project's files: ${(err as Error).message}`));
    return { source: null, files: [], local, stack: [] };
  }
  const stack = await detectStack(files, source.read).catch(() => []);
  s.stop(`${files.length} files · stack: ${stack.join(", ") || "not detected"}`);
  return { source, files, local, stack };
}

async function conventionsStep(forge: ForgeClient, address: GitAddress, change: boolean, opts: SetupOptions): Promise<void> {
  const { host, projectPath } = address;
  const cur = currentConventions(host, projectPath);
  if (cur.fromRepo) {
    log.info(`Conventions come from the repo's ${cur.path} — edit them there (it's what CI uses too).`);
    return;
  }
  if (cur.path && opts.conventions === "edit") return approve(host, projectPath, editInEditor(readFileSync(cur.path, "utf8")), "", null);
  if (cur.path && !opts.conventions) {
    const text0 = readFileSync(cur.path, "utf8");
    const keep = await ask(
      select({
        message: `Conventions: ${cur.path} (${lineCount(text0)} lines)`,
        options: [
          { value: "keep", label: "Keep" },
          { value: "edit", label: "Edit in $EDITOR" },
          { value: "new", label: "Replace (generate / suggest)" },
        ],
      }),
    );
    if (keep === "keep") return;
    if (keep === "edit") return approve(host, projectPath, editInEditor(text0), "", null);
  }

  const { source, files, local, stack } = await lookAtProject(forge, address, opts);
  const llm = llmOrNull();
  const suggestion = suggestConventions(stack, cur.path ?? undefined);
  // No checkout: the repo may still have a committed .ethos/conventions.md (what CI reads).
  const repoFile = !local && source && files.includes(".ethos/conventions.md") ? await source.read(".ethos/conventions.md").catch(() => null) : null;

  for (;;) {
    const how = await ask(
      select({
        message: "Conventions for this project",
        options: [
          ...(repoFile ? [{ value: "repo", label: "Use the repo's .ethos/conventions.md", hint: "what CI uses" }] : []),
          ...(source && llm ? [{ value: "gen", label: `Generate from ${local ? "this checkout" : `${host} (no checkout needed)`}`, hint: "you see the file list first" }] : []),
          { value: "suggest", label: `Start from ${suggestion.split("/").slice(-2).join("/")}`, hint: "closest match" },
          { value: "editor", label: "Write / paste in $EDITOR" },
        ],
      }),
    );
    if (how === "repo") return approve(host, projectPath, repoFile!, "", null);
    if (how === "suggest") return approve(host, projectPath, readFileSync(suggestion, "utf8"), "", null);
    if (how === "editor") return approve(host, projectPath, "", "", null);
    const draft = await generateFlow(source!, files, stack, `${host}/${projectPath}`, llm!);
    if (draft) return approve(host, projectPath, draft.conventions, draft.summary, () => generateFlow(source!, files, stack, `${host}/${projectPath}`, llm!));
  }
}

async function generateFlow(source: CrawlSource, files: string[], stack: string[], project: string, llm: NonNullable<ReturnType<typeof llmOrNull>>) {
  const picked = pickFiles(files);
  note(`${picked.join("\n")}\n+ directory tree (folders only)`, `Files to send from ${source.label} (${picked.length})`);
  if (!(await ask(confirm({ message: "Send these to the LLM?", initialValue: true })))) return null;

  const s = spinner();
  s.start("Reading files and scanning for secrets");
  let scrub: Awaited<ReturnType<typeof scrubPrompt>>;
  try {
    scrub = await scrubPrompt(project, stack, dirTree(files), await readSections(source, picked));
  } catch (err) {
    s.stop(pc.red(`Nothing sent: ${(err as Error).message}`));
    return null;
  }
  s.stop(`${scrub.sent.length} files ready`);
  if (scrub.dropped.length) log.warn(`Left out (gitleaks flagged them): ${scrub.dropped.join(", ")}`);
  if (scrub.scannerFailed) {
    log.warn(`gitleaks couldn't run (${scrub.scannerError}). Install it: https://github.com/gitleaks/gitleaks#installing`);
    if (!(await ask(confirm({ message: "Send without a secrets scan?", initialValue: false })))) return null;
  }

  s.start("Generating conventions");
  try {
    const out = await generateConventions(llm, scrub.prompt);
    s.stop("Draft ready");
    return out;
  } catch (err) {
    s.stop(pc.red(`Generation failed: ${(err as Error).message}`));
    return null;
  }
}

/** Show → approve / edit / regenerate; the 100-line cap is enforced here, on save. */
async function approve(host: string, path: string, text0: string, summary: string, regen: (() => Promise<{ conventions: string; summary: string } | null>) | null): Promise<void> {
  let draft = text0;
  if (!draft.trim()) draft = editInEditor("# Team Conventions\n\n");
  if (summary) note(summary, "What Ethos understood");
  for (;;) {
    const n = lineCount(draft);
    const over = n > CONVENTIONS_MAX_LINES;
    const choice = await ask(
      select({
        message: `Conventions — ${over ? pc.red(`${n}/${CONVENTIONS_MAX_LINES}`) : `${n}/${CONVENTIONS_MAX_LINES}`} lines`,
        options: [
          ...(over ? [] : [{ value: "save", label: "Save" }]),
          { value: "view", label: "Show it" },
          { value: "edit", label: over ? "Edit in $EDITOR (over the limit)" : "Edit in $EDITOR" },
          ...(regen ? [{ value: "regen", label: "Generate again" }] : []),
        ],
      }),
    );
    if (choice === "view") note(draft.trimEnd(), "conventions.md");
    else if (choice === "edit") draft = editInEditor(draft);
    else if (choice === "regen") {
      const next = await regen!();
      if (next) {
        draft = next.conventions;
        if (next.summary) note(next.summary, "What Ethos understood");
      }
    } else {
      const out = saveConventions(host, path, draft);
      log.success(`Saved ${out}. Commit it as .ethos/conventions.md to share it with the team and CI.`);
      return;
    }
  }
}

// ---- step 3: zones ----

const LEVEL_COLOR = { red: pc.red, amber: pc.yellow, green: pc.green } as const;

async function zonesStep(forge: ForgeClient, address: GitAddress, change: boolean, opts: SetupOptions): Promise<void> {
  const { host, projectPath } = address;
  const cur = currentZones(host, projectPath);
  if (cur.fromRepo) {
    log.info(`Zones come from the repo's ${cur.path} — edit them there (it's what CI uses too).`);
    return;
  }
  if (cur.path && (opts.zones === "edit" || !opts.zones)) {
    const raw0 = readFileSync(cur.path, "utf8");
    if (opts.zones === "edit") return saveZonesLoop(host, projectPath, editInEditor(raw0, "zones.yaml"), cur.graph);
    const keep = await ask(
      select({
        message: `Zones: ${cur.path}`,
        options: [
          { value: "keep", label: "Keep" },
          { value: "edit", label: "Edit in $EDITOR" },
          { value: "new", label: "Replace with a new draft" },
        ],
      }),
    );
    if (keep === "keep") return;
    if (keep === "edit") return saveZonesLoop(host, projectPath, editInEditor(raw0, "zones.yaml"), cur.graph);
  }

  const { source, files, local, stack } = await lookAtProject(forge, address, opts);
  const repoFile = !local && source && files.includes(".ethos/zones.yaml") ? await source.read(".ethos/zones.yaml").catch(() => null) : null;
  const draft = draftZones(files, stack);
  const draftYaml = renderZonesYaml(draft.zones, draft.templates);
  if (draft.zones.length) {
    note(
      draft.zones.map((z) => `${LEVEL_COLOR[z.level](z.level.padEnd(5))} ${z.id.padEnd(20)} ${String(draft.matched[z.id]).padStart(4)} files  ${pc.dim(z.paths.slice(0, 3).join(" ") + (z.paths.length > 3 ? " …" : ""))}`).join("\n"),
      `Zones drafted from ${draft.templates.join(" + ")}`,
    );
  } else if (source) log.info("No template zone matches this repo's files.");

  const how = await ask(
    select({
      message: "Zones mark where a mistake costs more, so reviews call it out. Optional.",
      options: [
        ...(repoFile ? [{ value: "repo", label: "Use the repo's .ethos/zones.yaml", hint: "what CI uses" }] : []),
        ...(draft.zones.length ? [{ value: "save", label: "Save this draft" }, { value: "edit", label: "Edit the draft in $EDITOR first" }] : [{ value: "edit", label: "Write zones in $EDITOR" }]),
        { value: "skip", label: "No zones for this project", hint: "won't ask again" },
      ],
    }),
  );
  if (how === "skip") {
    skipZones(host, projectPath);
    log.info("No zones. Add them later with `cli.ts zones generate`.");
    return;
  }
  const raw = how === "repo" ? repoFile! : how === "save" ? draftYaml : editInEditor(draft.zones.length ? draftYaml : renderZonesYaml([]), "zones.yaml");
  await saveZonesLoop(host, projectPath, raw, cur.graph);
  if (local && stack.some((t) => t === "node" || t === "typescript")) {
    log.info(`For import-aware matching (files a red zone pulls in): cli.ts zones graph ${projectPath} --repo ${local}`);
  }
}

/** Validation errors loop back to the editor; nothing invalid is ever written. */
async function saveZonesLoop(host: string, path: string, raw: string, graph: string | null): Promise<void> {
  for (;;) {
    try {
      const out = saveZones(host, path, raw);
      if (!out) {
        log.info("No zones defined, so none saved (won't ask again). Add them later with `cli.ts zones generate`.");
        return;
      }
      log.success(`Saved ${out}. Commit it as .ethos/zones.yaml to share it with the team and CI.`);
      if (graph) log.warn(`${graph} was built for the old zones — rebuild it with \`cli.ts zones graph\`.`);
      return;
    } catch (err) {
      if (!(err instanceof ZonesError)) throw err;
      log.error(err.message);
      if (!(await ask(confirm({ message: "Edit again? (No = discard)", initialValue: true })))) return;
      raw = editInEditor(raw, "zones.yaml");
    }
  }
}

// ---- step 5: weights ----

async function weightsStep(host: string, path: string, change: boolean): Promise<void> {
  const cur = currentWeights(host, path);
  const names = Object.keys(cur.weights);
  if (cur.fromRepo) {
    log.info(`Weights come from the repo's ${cur.rubricPath} — change them there (it's what CI uses too).`);
    return;
  }
  note(names.map((n) => `${n.padEnd(18)} ${String(cur.weights[n]).padStart(3)}`).join("\n") + `\n${"total".padEnd(18)} ${String(sum(cur.weights)).padStart(3)}`, "Category weights");

  const presets = Object.entries(WEIGHT_PRESETS).filter(([, p]) => presetFits(p.weights, names));
  const choice = await ask(
    select({
      message: "Weights for this project",
      options: [
        { value: "__keep", label: change ? "Keep these" : "Use these" },
        ...presets.map(([id, p]) => ({ value: id, label: p.label, hint: names.map((n) => p.weights[n]).join("/") })),
        { value: "__custom", label: "Custom" },
      ],
    }),
  );

  if (choice === "__keep") {
    // Built-in rubric: remember the answer so it isn't asked again. Own rubric.yml: nothing to change.
    if (cur.rubricPath === DEFAULT_RUBRIC_PATH) saveWeights(host, path, null);
    log.success(cur.rubricPath === DEFAULT_RUBRIC_PATH ? "Using the built-in weights for this project." : "Weights unchanged.");
    return;
  }
  const weights = choice === "__custom" ? await customWeights(cur.weights) : { ...WEIGHT_PRESETS[choice]!.weights };
  const out = saveWeights(host, path, weights);
  log.success(`Saved ${out}`);
}

async function customWeights(start: Record<string, number>): Promise<Record<string, number>> {
  for (;;) {
    const w: Record<string, number> = {};
    for (const [name, value] of Object.entries(start)) {
      const others = sum(w);
      const v = await ask(
        text({
          message: `${name}  ${pc.dim(`(so far ${others}, ${100 - others} left)`)}`,
          initialValue: String(value),
          validate: (s) => (/^\d+$/.test(s ?? "") && Number(s) <= 100 ? undefined : "Whole number 0–100"),
        }),
      );
      w[name] = Number(v);
    }
    const total = sum(w);
    if (total === 100) return w;
    const scaled = normalizeWeights(w);
    const next = await ask(
      select({
        message: `Total is ${total}, not 100`,
        options: [
          { value: "normalize", label: "Scale to 100", hint: Object.entries(scaled).map(([k, v]) => `${k} ${v}`).join(", ") },
          { value: "again", label: "Enter again" },
        ],
      }),
    );
    if (next === "normalize") return scaled;
    start = w;
  }
}

// ---- step 6: review picker ----

async function pickChange(forge: ForgeClient, projectPath: string): Promise<number | null> {
  const s = spinner();
  s.start("Loading open changes");
  const open = await forge.listProjectMergeRequests(projectPath, { state: "opened", maxPages: 1 }).catch((err: Error) => {
    s.stop(pc.red(`Could not list: ${err.message}`));
    return null;
  });
  if (open) s.stop(`${open.length} open`);
  const choice = await ask(
    select({
      message: "Review which?",
      options: [
        ...(open ?? []).slice(0, 30).map((m) => ({ value: m.iid, label: `${changeLabel(forge.type, m.iid)} ${m.title}`, hint: m.authorUsername })),
        { value: -1, label: "Enter a number" },
        { value: 0, label: "Exit" },
      ],
    }),
  );
  if (choice === 0) return null;
  if (choice > 0) return choice;
  return Number(await ask(text({ message: "MR/PR number", validate: (v) => (/^\d+$/.test(v ?? "") ? undefined : "A number") })));
}
