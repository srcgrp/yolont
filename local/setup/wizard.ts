import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { emitKeypressEvents } from "node:readline";
import { join, resolve } from "node:path";
import { autocompleteMultiselect, confirm, intro, isCancel, log, multiselect, note, outro, password, select, spinner, text } from "@clack/prompts";
import pc from "picocolors";
import { changeLabel, createForge, parseGitAddress, probeForgeType, type ForgeClient, type ForgeType, type GitAddress } from "../../src/forge/index.js";
import { configFilledKeys, forgeUrl, LLM_ENV_KEYS, loadConfig, reapplyConfigToEnv, saveConfig, type LlmProfile } from "../config/config.js";
import { getSecret, maskSecret, secretBackend, setSecret } from "../config/secrets.js";
import { forgeToken } from "../forge.js";
import { createLlmProvider, type LlmEnv } from "../../src/llm/index.js";
import {
  CONVENTIONS_MAX_LINES,
  currentConventions,
  dirTree,
  generateConventions,
  lineCount,
  lookAtProject,
  normalizePastedPath,
  sourceDirs,
  type ProjectLook,
  pickFiles,
  readSections,
  saveConventions,
  scrubPrompt,
  suggestConventions,
  type CrawlSource,
} from "../conventions/generate.js";
import { currentZones, draftZones, renderZonesYaml, saveZones, skipZones } from "../zones/generate.js";
import { ZonesError } from "../../src/zones/zones.js";
import { DEFAULT_RUBRIC_PATH } from "../paths.js";
import { runInteractiveReview } from "../review/interactiveReview.js";
import { openDb } from "../db/client.js";
import { addSource, checkSource, displayUrl, getSource, pendingToSend, pullSource, shareProject, sourceFor, syncSource, type SourceStatus, type SyncResult } from "../sync/source.js";
import type { ImportResult } from "../sync/records.js";
import type { SourceConfig } from "../config/config.js";
import { PROFILE_NAME, PROVIDER_PRESETS, saveForge, saveLlmProfile, currentWeights, missingSteps, normalizeWeights, presetFits, saveWeights, testForge, testLlmProfile, tokenHelpUrl, WEIGHT_PRESETS, type Step } from "./state.js";

/** Ctrl-C: leave Ethos. */
class Cancelled extends Error {}
/** Esc: leave this step (nothing saved) and go back to the menu. */
class Back extends Error {}

// clack reports Esc and Ctrl-C both as "cancel"; the last key pressed tells them apart. Our
// listener is registered before any prompt's, so it has run by the time the prompt resolves.
let lastKey = "";
let tracking = false;
function trackKeys(): void {
  if (tracking || !process.stdin.isTTY) return;
  tracking = true;
  emitKeypressEvents(process.stdin);
  process.stdin.on("keypress", (_s: string, k?: { name?: string; ctrl?: boolean }) => {
    lastKey = k?.ctrl && k.name === "c" ? "ctrl-c" : (k?.name ?? "");
    // A pasted trailing newline arrives as "\n" (key "enter"), not Enter ("\r", key "return").
    // readline treats it as end-of-line: it clears the input and files it in history, so the
    // paste flashes and vanishes (↑ brings it back). Turn it into a real Enter first — this
    // listener runs before readline's, which then sees a finished prompt.
    if (newlineSubmits && k?.name === "enter") process.stdin.emit("keypress", "\r", { name: "return", sequence: "\r", ctrl: false, meta: false, shift: false });
  });
}

/** Only for single-line inputs: a multi-line prompt (the review's focus note) needs real newlines. */
let newlineSubmits = false;
async function askLine<T>(prompt: Promise<T | symbol>): Promise<T> {
  newlineSubmits = true;
  try {
    return await ask(prompt);
  } finally {
    newlineSubmits = false;
  }
}

/** Unwraps a clack answer: Esc → Back (to the menu), Ctrl-C → Cancelled (quit). */
async function ask<T>(prompt: Promise<T | symbol>): Promise<T> {
  const v = await prompt;
  if (isCancel(v)) throw lastKey === "escape" ? new Back() : new Cancelled();
  return v as T;
}

/** Runs one step; Esc inside it returns false instead of ending the wizard. */
async function orBack(step: () => Promise<unknown>): Promise<boolean> {
  try {
    await step();
    return true;
  } catch (err) {
    if (err instanceof Back) {
      log.info("Back — nothing saved for that step.");
      return false;
    }
    throw err;
  }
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
  trackKeys();
  log.message(pc.dim("Esc = back · Ctrl-C = quit"));
  try {
    const forceAll = !!opts.all;
    const wants = (s: Step, missing: Step[]) => forceAll || opts.steps?.includes(s) || (!opts.steps && missing.includes(s));
    const change = (s: Step) => forceAll || !!opts.steps?.includes(s);

    // LLM profiles are global: `setup --step llm` needs no project, so don't make it touch the forge.
    const needsProject = opts.review || forceAll || !opts.steps || opts.steps.some((s) => s !== "llm");
    if (!needsProject) {
      await orBack(() => llmStep(true));
      outro("Done.");
      return;
    }

    // Team data first: pulled conventions/zones change what's missing below.
    await orBack(() => teamCheck());

    // The git host comes first: every other step needs it. Esc here has nothing to go back to.
    const raw = opts.address ?? originAddress();
    const parsed = parseAddress(raw);
    const missing = missingSteps({ host: parsed?.host, projectPath: parsed?.projectPath });
    let ctx: { forge: ForgeClient; address: GitAddress };
    try {
      ctx = await forgeStep(parsed, raw, wants("forge", missing) || !parsed);
    } catch (err) {
      if (err instanceof Back) throw new Cancelled();
      throw err;
    }

    // Walk what's missing (or what was asked for). Esc skips to the menu (bare `ethos`) or to the next step (`setup`).
    const missingNow = missingSteps({ host: ctx.address.host, projectPath: ctx.address.projectPath });
    for (const s of ["llm", "conventions", "zones", "weights"] as const) {
      if (!wants(s, missingNow)) continue;
      if (!(await orBack(() => runStep(s, ctx, change(s), opts))) && opts.review) break;
    }

    if (!opts.review) {
      outro("Setup saved.");
      return;
    }
    if (ctx.address.ref) await orBack(() => reviewThenCheckQuit(ctx, ctx.address.ref!.number));
    await mainMenu(ctx, opts);
    outro("Bye.");
  } catch (err) {
    if (err instanceof Cancelled) {
      outro("Cancelled.");
      return;
    }
    throw err;
  }
}

async function runStep(s: Step, ctx: { forge: ForgeClient; address: GitAddress }, change: boolean, opts: SetupOptions): Promise<void> {
  const { forge, address } = ctx;
  if (s === "llm") return llmStep(change);
  if (s === "conventions") return conventionsStep(forge, address, change, opts);
  if (s === "zones") return zonesStep(forge, address, change, opts);
  if (s === "weights") return weightsStep(address.host, address.projectPath, change);
  // A different address/token may point at another project: the menu follows it.
  Object.assign(ctx, await forgeStep(address, `https://${address.host}/${address.projectPath}`, true));
}

/** The review handles its own cancel: Esc there returns to the menu, Ctrl-C still quits. */
async function reviewThenCheckQuit(ctx: { forge: ForgeClient; address: GitAddress }, mrIid: number): Promise<void> {
  lastKey = "";
  await runInteractiveReview({ forge: ctx.forge, project: ctx.address.projectPath, mrIid });
  if (lastKey === "ctrl-c") throw new Cancelled();
}

const STEP_LABELS: Record<Step, string> = { forge: "Git host & token", llm: "LLM", conventions: "Conventions", zones: "Zones", weights: "Scoring weights" };

/** Bare `ethos` once set up: review, or revisit any step. Esc inside anything comes back here; Esc here exits. */
async function mainMenu(ctx: { forge: ForgeClient; address: GitAddress }, opts: SetupOptions): Promise<void> {
  for (;;) {
    const missing = missingSteps({ host: ctx.address.host, projectPath: ctx.address.projectPath });
    const teamLabel = await teamMenuLabel(ctx.address);
    let choice: string;
    try {
      choice = await ask(
        select({
          message: `${ctx.address.projectPath} · ${ctx.address.host}`,
          options: [
            { value: "review", label: "Review an open MR/PR" },
            ...(Object.keys(STEP_LABELS) as Step[]).map((s) => ({ value: s, label: `${missing.includes(s) ? pc.red("✗") : pc.green("✓")} ${STEP_LABELS[s]}` })),
            { value: "team", label: teamLabel },
            { value: "exit", label: "Exit" },
          ],
        }),
      );
    } catch (err) {
      if (err instanceof Back) return;
      throw err;
    }
    if (choice === "exit") return;
    if (choice === "team") {
      await orBack(() => teamMenu(ctx.address));
      continue;
    }
    if (choice === "review") {
      await orBack(async () => {
        const mrIid = await pickChange(ctx.forge, ctx.address.projectPath);
        if (mrIid !== null) await reviewThenCheckQuit(ctx, mrIid);
      });
      continue;
    }
    await orBack(() => runStep(choice as Step, ctx, true, opts));
  }
}

// ---- team data (TEAM_SYNC.md) ----

const describeStatus = (st: SourceStatus) =>
  st.error
    ? pc.yellow(`couldn't reach it: ${st.error}`)
    : st.incoming + st.outgoing === 0
      ? "up to date"
      : [st.incoming && `${st.incoming} update(s) from the team to get`, st.outgoing && `${st.outgoing} change(s) of yours to send`].filter(Boolean).join(" · ");

async function checkAll(sources: SourceConfig[] = loadConfig().sources ?? []): Promise<{ source: SourceConfig; status: SourceStatus }[]> {
  if (sources.length === 0) return [];
  const s = spinner();
  s.start("Checking team data");
  const db = openDb();
  try {
    const out = [];
    for (const source of sources) out.push({ source, status: await checkSource(db, source) });
    s.stop("Team data checked");
    return out;
  } finally {
    db.close();
  }
}

/** Get and/or send, then say what happened. Errors are shown, never thrown: team data must not block a review. */
async function runSync(source: SourceConfig, mode: "sync" | "pull"): Promise<void> {
  const s = spinner();
  s.start(mode === "sync" ? `Syncing ${source.name}` : `Getting updates from ${source.name}`);
  const db = openDb();
  try {
    const r: ImportResult & Partial<SyncResult> = mode === "sync" ? await syncSource(db, source) : await pullSource(db, source);
    const sent = r.sent !== undefined ? `, sent ${r.sent} record(s)${r.deletedShared ? `, removed ${r.deletedShared}` : ""}` : "";
    s.stop(`${source.name}: got ${r.imported} record(s)${r.removed ? `, ${r.removed} removed` : ""}${r.restored ? `, restored ${r.restored} of yours` : ""}${sent}`);
    if (r.rejected.length) log.warn(`Skipped ${r.rejected.length} file(s) that don't belong where they are (e.g. ${r.rejected[0]}).`);
  } catch (err) {
    s.error(`${source.name}: not synced`);
    log.error((err as Error).message);
  } finally {
    db.close();
  }
}

/** "Team data · 2 to send" — counted locally, so a review just done shows up without a fetch. */
async function teamMenuLabel(address: GitAddress): Promise<string> {
  const source = sourceFor(address.host, address.projectPath);
  if (!source) return `Team data${pc.dim(" (not shared)")}`;
  const db = openDb();
  try {
    const n = await pendingToSend(db, source);
    return `Team data${n ? pc.yellow(` · ${n} to send`) : pc.dim(` · ${source.name}`)}`;
  } catch {
    return "Team data";
  } finally {
    db.close();
  }
}

/** Every run: tell what's waiting in each team data repo, and offer to sync. */
async function teamCheck(): Promise<void> {
  for (const { source, status } of await checkAll()) {
    log.info(`Team data ${pc.bold(source.name)}: ${describeStatus(status)}`);
    if (status.error || status.incoming + status.outgoing === 0) continue;
    const choice = await ask<string>(
      select({
        message: `Sync ${source.name} now?`,
        options: [
          { value: "sync", label: "Get updates and send mine" },
          ...(status.incoming ? [{ value: "pull", label: "Only get the team's updates" }] : []),
          { value: "later", label: "Later" },
        ],
      }),
    );
    if (choice !== "later") await runSync(source, choice as "sync" | "pull");
  }
}

/** Connects a new team data repo; null when cancelled or it failed (the error is shown). */
async function connectSource(): Promise<SourceConfig | null> {
  note(
    "A git repo your team shares for Ethos data: reviews, corrections, memory, conventions and zones.\nCreate an empty private repo for it (members need read + write), then paste its address.\nOnly projects you choose to share are ever sent, and gitleaks checks everything first.",
    "Team data",
  );
  const url = await askLine<string>(text({ message: "Team data repo (git address)", placeholder: "git@gitlab.com:team/ethos-data.git", validate: (v) => (v?.trim() ? undefined : "Required") }));
  const taken = new Set((loadConfig().sources ?? []).map((s) => s.name));
  const name = await askLine<string>(
    text({ message: "Short name for it", initialValue: taken.has("team") ? "" : "team", validate: (v) => (!/^[a-z0-9][a-z0-9-]*$/.test(v ?? "") ? "lowercase letters, digits, '-'" : taken.has(v!) ? "Already used" : undefined) }),
  );
  const member = loadConfig().member?.name ?? (await askLine<string>(text({ message: "Your name in team data", initialValue: userInfo().username })));
  const s = spinner();
  s.start("Cloning");
  try {
    const source = await addSource(name, url.trim(), member);
    s.stop(`Connected ${name}`);
    return source;
  } catch (err) {
    s.error("Not connected");
    log.error((err as Error).message);
    return null;
  }
}

async function teamMenu(address: GitAddress): Promise<void> {
  const project = `${address.host}/${address.projectPath}`;
  const sources = loadConfig().sources ?? [];
  let source = sourceFor(address.host, address.projectPath);
  if (!source) {
    // Never preselected: with a company and a personal repo, a wrong default would leak.
    const pick =
      sources.length === 0
        ? "new"
        : await ask<string>(
            select({
              message: `${project} isn't shared. Share it through`,
              options: [
                ...sources.map((s) => ({ value: s.name, label: s.name, hint: displayUrl(s.url) })),
                { value: "new", label: "Connect another team data repo" },
                { value: "no", label: "Don't share it" },
              ],
            }),
          );
    const target = pick === "new" ? await connectSource() : sources.find((s) => s.name === pick);
    if (pick === "new" && !target) return;
    if (target && (await ask<boolean>(confirm({ message: `Share ${project} through ${target.name}? Its reviews, corrections, memory, conventions and zones go to that repo.`, initialValue: false })))) {
      try {
        const { copied, kept } = await shareProject(target.name, address.host, address.projectPath);
        if (copied.length) log.success(`Moved into team data: ${copied.join(", ")}`);
        if (kept.length) log.warn(`The team already has ${kept.join(", ")}: theirs is used. Yours stays in ~/.config/ethos.`);
        source = getSource(target.name);
      } catch (err) {
        log.error((err as Error).message);
        return;
      }
    }
  }
  // Not shared: still let a one-repo member get updates; with several, the start check covers each.
  const all = loadConfig().sources ?? [];
  source ??= all.length === 1 ? all[0] : undefined;
  if (!source) {
    if (all.length > 1) log.info("Each team data repo is offered at the start of every run, or run `ethos sync`.");
    return;
  }
  const status = (await checkAll([source]))[0]!.status;
  const choice = await ask<string>(
    select({
      message: `${source.name}: ${describeStatus(status)}`,
      options: [
        { value: "sync", label: "Get updates and send mine" },
        { value: "pull", label: "Only get the team's updates" },
        { value: "back", label: "Back" },
      ],
    }),
  );
  if (choice !== "back") await runSync(source, choice as "sync" | "pull");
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
      const input = await askLine(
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
      token = (await askLine(password({ message: `Token for ${address.host}`, validate: (v) => (v?.trim() ? undefined : "Required") }))).trim();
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

    saveForge(address.host, type, isNew ? token : undefined);
    if (isNew) log.success(`Token saved to ${secretBackend()}.`);
    return { forge, address };
  }
}

// ---- step 4: LLM profile ----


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
        const key = (await askLine(password({ message: `API key for '${choice}' (none saved)`, validate: (v) => (v?.trim() ? undefined : "Required") }))).trim();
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
      baseUrl = await askLine(text({ message: "Base URL", placeholder: "https://gateway.example.com/v1", initialValue: baseUrl ?? "", validate: (v) => (/^https?:\/\/\S+$/.test(v ?? "") ? undefined : "An http(s) URL") }));
    }
    model = await askLine(text({ message: "Model id", initialValue: model ?? "", validate: (v) => (v?.trim() ? undefined : "Required") }));
    if (preset.provider !== "ollama") {
      key = (await askLine(password({ message: `API key for ${preset.label}`, validate: (v) => (v?.trim() ? undefined : "Required") }))).trim();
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
  const name = await askLine(
    text({
      message: "Name this profile",
      initialValue: taken.has(preset.name) ? `${preset.name}-${model.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}` : preset.name,
      validate: (v) => (PROFILE_NAME.test(v ?? "") ? undefined : "Letters, digits, . _ -"),
    }),
  );
  saveLlmProfile({ name, provider: preset.provider, model, ...(baseUrl && { baseUrl }) }, key);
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

const looks = new Map<string, Promise<ProjectLook>>();

/** Once per wizard run (a run is short; the panel calls lookAtProject fresh each time). */
function lookAtProjectOnce(forge: ForgeClient, address: GitAddress, opts: SetupOptions): Promise<ProjectLook> {
  const key = `${address.host}/${address.projectPath}/${opts.repo ?? ""}`;
  if (!looks.has(key)) looks.set(key, doLook(forge, address, opts));
  return looks.get(key)!;
}

async function doLook(forge: ForgeClient, { projectPath }: GitAddress, opts: SetupOptions): Promise<ProjectLook> {
  const s = spinner();
  s.start("Looking at the project");
  const look = await lookAtProject(forge, projectPath, opts.repo);
  if (look.mismatch) log.warn(`${look.mismatch} What's drafted from it may not fit.`);
  s.stop(look.error ? pc.yellow(`Couldn't list the project's files: ${look.error}`) : `${look.files.length} files · stack: ${look.stack.join(", ") || "not detected"}`);
  return look;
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

  const { source, files, local, stack } = await lookAtProjectOnce(forge, address, opts);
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
          { value: "file", label: "Use an existing file", hint: "type or paste its path" },
          { value: "editor", label: "Write / paste in $EDITOR" },
        ],
      }),
    );
    if (how === "repo") return approve(host, projectPath, repoFile!, "", null);
    if (how === "suggest") return approve(host, projectPath, readFileSync(suggestion, "utf8"), "", null);
    if (how === "editor") return approve(host, projectPath, "", "", null);
    if (how === "file") {
      const text0 = await pickConventionsFile();
      if (text0 !== null) return approve(host, projectPath, text0, "", null);
      continue;
    }
    const draft = await generateFlow(source!, files, stack, `${host}/${projectPath}`, llm!);
    if (draft) return approve(host, projectPath, draft.conventions, draft.summary, () => generateFlow(source!, files, stack, `${host}/${projectPath}`, llm!));
  }
}

async function generateFlow(source: CrawlSource, files: string[], stack: string[], project: string, llm: NonNullable<ReturnType<typeof llmOrNull>>) {
  // 1. Which folders show the conventions best (none = a spread over the whole repo).
  const dirs = sourceDirs(files);
  const chosenDirs = dirs.length
    ? await ask(
        autocompleteMultiselect({
          message: "Folders that show this project's conventions best (type to filter, Tab to select, Enter to continue; none = whole repo)",
          options: dirs.map((d) => ({ value: d.dir, label: d.dir, hint: `${d.count} files` })),
          required: false,
          maxItems: 12,
        }),
      )
    : [];
  // 2. The exact files: all ticked, untick anything that shouldn't leave the machine.
  const candidates = pickFiles(files, 6, 2, chosenDirs);
  if (!candidates.length) {
    log.warn("No files to send.");
    return null;
  }
  const picked = await ask(
    multiselect({
      message: `Files to send from ${source.label} (+ the folder tree) — untick any you don't want sent`,
      options: candidates.map((f) => ({ value: f, label: f })),
      initialValues: candidates,
      required: true,
      maxItems: 15,
    }),
  );
  if (!(await ask(confirm({ message: `Send ${picked.length} files to the LLM? (gitleaks scans them first)`, initialValue: true })))) return null;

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

/** "Use an existing file": a pasted path (~ and relative work). null = go back to the menu. */
async function pickConventionsFile(): Promise<string | null> {
  for (;;) {
    // Plain text, not the path prompt: that one pre-fills cwd, so a pasted absolute path got appended to it.
    const raw = (await askLine(text({ message: "Path to a conventions file (paste it, or drag the file here; empty = back)", placeholder: "~/team/CONVENTIONS.md" }))) ?? "";
    const input = normalizePastedPath(raw, homedir());
    if (!input) return null;
    const p = resolve(input);
    if (!existsSync(p)) {
      log.warn(`Not found: ${p}`);
      continue;
    }
    if (!statSync(p).isFile()) {
      log.warn(`That's a folder, not a file: ${p}`);
      continue;
    }
    const text0 = readFileSync(p, "utf8");
    if (text0.includes("\0")) {
      log.warn("That looks like a binary file.");
      continue;
    }
    log.info(`Loaded ${p} (${lineCount(text0)} lines). It's copied into this project's conventions; the original isn't changed.`);
    return text0;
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

  const { source, files, local, stack } = await lookAtProjectOnce(forge, address, opts);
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
    log.info("No zones. Add them later with `ethos zones generate`.");
    return;
  }
  const raw = how === "repo" ? repoFile! : how === "save" ? draftYaml : editInEditor(draft.zones.length ? draftYaml : renderZonesYaml([]), "zones.yaml");
  await saveZonesLoop(host, projectPath, raw, cur.graph);
  if (local && stack.some((t) => t === "node" || t === "typescript")) {
    log.info(`For import-aware matching (files a red zone pulls in): ethos zones graph ${projectPath} --repo ${local}`);
  }
}

/** Validation errors loop back to the editor; nothing invalid is ever written. */
async function saveZonesLoop(host: string, path: string, raw: string, graph: string | null): Promise<void> {
  for (;;) {
    try {
      const out = saveZones(host, path, raw);
      if (!out) {
        log.info("No zones defined, so none saved (won't ask again). Add them later with `ethos zones generate`.");
        return;
      }
      log.success(`Saved ${out}. Commit it as .ethos/zones.yaml to share it with the team and CI.`);
      if (graph) log.warn(`${graph} was built for the old zones — rebuild it with \`ethos zones graph\`.`);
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
      const v = await askLine(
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
        { value: 0, label: "Back to menu" },
      ],
    }),
  );
  if (choice === 0) return null;
  if (choice > 0) return choice;
  return Number(await askLine(text({ message: "MR/PR number", validate: (v) => (/^\d+$/.test(v ?? "") ? undefined : "A number") })));
}
