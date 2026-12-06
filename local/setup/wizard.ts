import { execFileSync, spawnSync } from "node:child_process";
import { header, icon, iconSample, nerdIcons, panel, type IconName } from "./ui.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { emitKeypressEvents } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { autocompleteMultiselect, confirm, intro, isCancel, log, multiselect, note, outro, password, select, spinner, text } from "@clack/prompts";
import pc from "picocolors";
import { changeLabel, createForge, parseGitAddress, probeForgeType, type ForgeClient, type ForgeType, type GitAddress } from "../../src/forge/index.js";
import { configFilledKeys, forgeUrl, LLM_ENV_KEYS, loadConfig, reapplyConfigToEnv, saveConfig, type LlmProfile } from "../config/config.js";
import { getSecret, maskSecret, secretBackend, setSecret } from "../config/secrets.js";
import { forgeToken } from "../forge.js";
import { createLlmProvider, type LlmEnv } from "../../src/llm/index.js";
import {
  conventionsMaxLines,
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
import { currentZones, draftZones, generateZones, keepMatching, renderZonesYaml, saveZones, skipZones, zonesPrompt } from "../zones/generate.js";
import { parseZones, ZonesError } from "../../src/zones/zones.js";
import { loadRubric } from "../../src/rubric/loader.js";
import { DEFAULT_ALWAYS_HIGH, loadPolicy, parsePolicy, PolicyError, renderPolicyYaml, type Policy } from "../../src/risk.js";
import { listAuthors } from "../db/repo.js";
import { repoYolontDir, resolveProjectFiles } from "../conventions/resolve.js";
import { scanDiffForSecrets } from "../../src/checks/secrets.js";
import { DEFAULT_RUBRIC_PATH, bareHost } from "../paths.js";
import { runInteractiveReview } from "../review/interactiveReview.js";
import { openDb } from "../db/client.js";
import { addSource, checkSource, displayUrl, getSource, isKeptLocal, keepLocal, pendingToSend, removeSource, sendingMode, setSending, sourceDir, waitingForMerge, pullSource, shareProject, sourceFor, sourcesForHost, stopUsing, syncSource, type SourceStatus, type SyncResult } from "../sync/source.js";
import type { ImportResult } from "../sync/records.js";
import type { SourceConfig } from "../config/config.js";
import { agentSetups, onPath } from "./agents.js";
import { GITLEAKS_VERSION, gitleaksAsset, gitleaksWorks, installGitleaks, LOCAL_GITLEAKS } from "./gitleaks.js";
import { installKind, installLatest, isNewer, latestVersion, ownVersion } from "./version.js";
import { PROFILE_NAME, PROVIDER_PRESETS, removeForge, removeLlmProfile, saveForge, saveLlmProfile, currentWeights, missingSteps, normalizeWeights, presetFits, saveWeights, testForge, testLlmProfile, tokenHelpUrl, WEIGHT_PRESETS, type Step } from "./state.js";

/** Ctrl-C: leave Yolont. */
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
  /** Finish with the review picker (bare `yolont`). */
  review?: boolean;
  /** `conventions generate --repo <path>`: crawl this checkout instead of cwd. */
  repo?: string;
  /** `conventions generate|edit`: skip keep/change and go straight to it. */
  conventions?: "generate" | "edit";
  /** `zones generate|edit`: same, for zones. */
  zones?: "generate" | "edit";
}

/**
 * `yolont` / `yolont setup`. Bare `yolont` asks only for what's missing, then picks a PR to
 * review, so a configured machine goes straight to the picker. Every step shows the saved
 * value first, so re-running is cheap.
 */
export async function runSetup(opts: SetupOptions): Promise<void> {
  const version = ownVersion();
  latestCheck = latestVersion(); // in the background; the menu shows it if it came back
  header(`${version ? `v${version} · ` : ""}PR reviews that look twice · Esc = back · Ctrl-C = quit`);
  await offerInstallOnce();
  await ensureGitleaks();
  await askIconsOnce();
  intro(opts.review ? "Yolont" : "Yolont setup");
  trackKeys();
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

    // The project's memory repo next: pulled conventions/zones change what's missing below.
    await orBack(() => memoryStep(ctx.address));

    // Walk what's missing (or what was asked for). Esc skips to the menu (bare `yolont`) or to the next step (`setup`).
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

const STEP_ICONS: Record<Step, IconName> = { forge: "git", llm: "llm", conventions: "conventions", zones: "zones", weights: "weights" };

/** First run on a terminal: show some Nerd Font icons and ask if they draw; saved either way. */
/** npx keeps packages in its cache under `_npx/`; running from there means `yolont` isn't installed. */
export const runningFromNpx = (script = process.argv[1] ?? "") => installKind(script) === "npx";

let latestCheck: Promise<string | undefined> = Promise.resolve(undefined);

/** The newer npm version, if there is one. Waits at most a moment for the background check. */
async function newerVersion(): Promise<string | undefined> {
  const [current, latest] = [ownVersion(), await Promise.race([latestCheck, new Promise<undefined>((r) => setTimeout(() => r(undefined), 300))])];
  return current && latest && isNewer(latest, current) ? latest : undefined;
}

/** Menu "Update": npm installs update in place; npx and source checkouts get the command to run. */
async function updateMenu(latest: string): Promise<void> {
  const kind = installKind();
  if (kind === "source") {
    log.info(`This is a source checkout. Update it with ${pc.bold("git pull && npm ci")}, or install the package: ${pc.bold(`npm install -g yolont@${latest}`)}`);
    return;
  }
  if (kind === "npx") {
    log.info(`Run ${pc.bold("npx yolont@latest")} next time, or install it once: ${pc.bold(`npm install -g yolont@${latest}`)}`);
    return;
  }
  if (!(await ask<boolean>(confirm({ message: `Update to v${latest}? (npm install -g yolont@${latest})`, initialValue: true })))) return;
  if (installLatest(latest)) {
    outro(`Updated to v${latest}. Run ${pc.bold("yolont")} again to use it.`);
    process.exit(0); // this process still runs the old code
  }
  log.warn("npm couldn't update it (often a permissions issue): https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally");
}

/** First run through npx: offer `npm install -g` so later runs are just `yolont`. Asked once. */
async function offerInstallOnce(): Promise<void> {
  if (!runningFromNpx() || loadConfig().installOffered || !process.stdout.isTTY) return;
  const version = ownVersion() ?? "latest";
  const ok = await confirm({ message: `Install the \`yolont\` command, so next time you just type \`yolont\`? (npm install -g yolont@${version})`, initialValue: true });
  if (isCancel(ok)) return;
  saveConfig({ ...loadConfig(), installOffered: true });
  if (!ok) {
    log.info(pc.dim("OK. Install it any time with `npm install -g yolont`."));
    return;
  }
  if (installLatest(version)) log.success(`Installed. From now on run ${pc.bold("yolont")} (no npx).`);
  else
    log.warn(
      `Couldn't install it (often a permissions issue with npm's global folder). Run \`npm install -g yolont\` yourself; for permission errors see https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally`,
    );
}

/** Every run while it's missing: without gitleaks no diff is ever sent to the LLM (fail-closed). */
async function ensureGitleaks(): Promise<void> {
  if (gitleaksWorks() || !process.stdout.isTTY) return;
  const help = "https://github.com/gitleaks/gitleaks#installing";
  if (!gitleaksAsset()) {
    log.warn(`gitleaks (the secret scanner) isn't installed, so reviews will skip the LLM. Install it: ${help}`);
    return;
  }
  const ok = await confirm({
    message: `gitleaks (the secret scanner) isn't installed. Without it, reviews never reach the LLM. Download the official v${GITLEAKS_VERSION} (checksum-verified) into ${LOCAL_GITLEAKS}?`,
    initialValue: true,
  });
  if (isCancel(ok) || !ok) {
    log.warn(`Reviews will skip the LLM until gitleaks is installed: ${help}`);
    return;
  }
  const s = spinner();
  s.start(`Downloading gitleaks v${GITLEAKS_VERSION}`);
  try {
    await installGitleaks();
    s.stop(gitleaksWorks() ? `gitleaks v${GITLEAKS_VERSION} installed.` : pc.yellow("Downloaded, but it doesn't run on this machine."));
  } catch (err) {
    s.stop(pc.red(`gitleaks install failed: ${describeFetchError(err)}`));
    log.warn(`Install it yourself: ${help}`);
  }
}

async function askIconsOnce(): Promise<void> {
  if (loadConfig().icons || !process.stdout.isTTY) return;
  const ok = await confirm({ message: `Do these look like icons (not boxes or "?")?   ${iconSample()}`, initialValue: true });
  if (isCancel(ok)) return;
  saveConfig({ ...loadConfig(), icons: ok ? "nerd" : "plain" });
  log.info(pc.dim(ok ? "Nerd Font icons on. Turn off with `icons: plain` in config.yaml." : "Plain text. Install a Nerd Font and set `icons: nerd` in config.yaml for icons."));
}

/** Where things stand, shown once when the main menu opens. */
function statusPanel(ctx: { forge: ForgeClient; address: GitAddress }, teamLabel: string, latest?: string): void {
  const config = loadConfig();
  const llm = config.llmProfiles.find((p) => p.name === config.defaultLlmProfile);
  panel("Yolont", [
    [`${icon(ctx.forge.type === "github" ? "github" : "gitlab")}Project`, `${pc.bold(ctx.address.projectPath)} ${pc.dim(`· ${ctx.address.host}`)}`],
    [`${icon("llm")}LLM`, llm ? `${llm.name} ${pc.dim(`· ${llm.model}`)}` : pc.yellow("not set")],
    [`${icon("memory")}Memory`, teamLabel.replace(/^Memory repo( · )?/, "") || "—"],
    [`${icon("type")}Change type`, CHANGE_TYPE_MODES[config.changeType ?? "label"].label],
    [`${icon("sync")}Version`, `v${ownVersion() ?? "?"}${latest ? pc.yellow(` · v${latest} is out`) : ""}`],
  ]);
}

const STEP_LABELS: Record<Step, string> = { forge: "Git host & token", llm: "LLM", conventions: "Conventions", zones: "Zones", weights: "Scoring weights" };

/** Bare `yolont` once set up: review, or revisit any step. Esc inside anything comes back here; Esc here exits. */
async function mainMenu(ctx: { forge: ForgeClient; address: GitAddress }, opts: SetupOptions): Promise<void> {
  const latest = await newerVersion();
  statusPanel(ctx, await teamMenuLabel(ctx.address), latest);
  for (;;) {
    const missing = missingSteps({ host: ctx.address.host, projectPath: ctx.address.projectPath });
    const teamLabel = await teamMenuLabel(ctx.address);
    let choice: string;
    try {
      choice = await ask(
        select({
          message: `${ctx.address.projectPath} · ${ctx.address.host}`,
          options: [
            { value: "review", label: `${icon("review")}${pc.bold("Review an open MR/PR")}` },
            ...(latest ? [{ value: "update", label: pc.yellow(`${icon("sync")}Update to v${latest}`), hint: `you have v${ownVersion()}` }] : []),
            ...(Object.keys(STEP_LABELS) as Step[]).map((s) => ({
              value: s,
              label: `${missing.includes(s) ? pc.red(nerdIcons() ? icon("missing") : "✗ ") : pc.green(nerdIcons() ? icon("ok") : "✓ ")}${icon(STEP_ICONS[s])}${STEP_LABELS[s]}`,
            })),
            { value: "team", label: `${icon("memory")}${teamLabel}` },
            { value: "changeType", label: `${icon("type")}Change type: ${CHANGE_TYPE_MODES[loadConfig().changeType ?? "label"].label}` },
            { value: "risk", label: `${icon("zones")}Risk policy: ${riskLabel(ctx.address)}`, hint: "how many humans a PR should get, by what it changes" },
            { value: "panel", label: `${icon("weights")}Open the panel`, hint: "reviews, findings, conventions and zones in your browser" },
            { value: "agent", label: `${icon("llm")}Connect your coding agent`, hint: "team rules + a pre-PR checklist in Claude Code, VS Code, Cursor…" },
            { value: "remove", label: `${icon("remove")}Remove saved…`, hint: "LLM keys, git host tokens, memory repos" },
            { value: "exit", label: `${icon("exit")}Exit` },
          ],
        }),
      );
    } catch (err) {
      if (err instanceof Back) return;
      throw err;
    }
    if (choice === "exit") return;
    if (choice === "panel") {
      // The panel keeps running after the wizard ends (Ctrl+C stops it); it prints its own link.
      const [{ startDashboard }, { forgeFor }] = await Promise.all([import("../backoffice/server.js"), import("../forge.js")]);
      try {
        await startDashboard({ forgeFor: (host) => forgeFor(host) });
        outro("Panel running. Open the link above; Ctrl+C here stops it.");
        return;
      } catch (err) {
        log.error(`Couldn't start the panel: ${(err as Error).message} (another one may already be on port 4173: yolont panel --port 4174)`);
        continue;
      }
    }
    if (choice === "update") {
      await orBack(() => updateMenu(latest!));
      continue;
    }
    if (choice === "agent") {
      await orBack(() => connectAgentMenu());
      continue;
    }
    if (choice === "remove") {
      await orBack(() => removeMenu(ctx.address));
      continue;
    }
    if (choice === "risk") {
      await orBack(() => riskMenu(ctx.address));
      continue;
    }
    if (choice === "changeType") {
      await orBack(() => changeTypeMenu());
      continue;
    }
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

// ---- coding agents (MCP) ----

/** Registers `yolont mcp` with the user's coding agent: runs the agent's own CLI after asking, else shows what to paste. */
async function connectAgentMenu(): Promise<void> {
  note(
    "Your agent gets two read-only tools: the team's guidelines, and a pre-PR checklist for your\nbranch (conventions, zones, change-type checks, your past lessons, a local secret scan).\nNo LLM call, no score, nothing posted: your agent's own model does the checking.\nIn the agent, try /yolont-check before opening a PR.",
    "Yolont in your coding agent",
  );
  const setups = agentSetups();
  const id = await ask<string>(select({ message: "Which agent?", options: setups.map((a) => ({ value: a.id, label: a.label })) }));
  const agent = setups.find((a) => a.id === id)!;
  // ponytail: no Windows run for VS Code, a JSON arg doesn't survive cmd.exe quoting; it gets the paste instead.
  const runnable = agent.run && !(process.platform === "win32" && agent.id === "vscode") && onPath(agent.run.bin);
  if (runnable && (await ask<boolean>(confirm({ message: `Run \`${agent.run!.bin} ${agent.run!.args.join(" ")}\`?`, initialValue: true })))) {
    const r = spawnSync(agent.run!.bin, agent.run!.args, { stdio: "inherit", shell: process.platform === "win32" });
    if (r.status === 0) {
      log.success(`Connected. Open ${agent.label} in a project and try /yolont-check.`);
      return;
    }
    log.warn(`${agent.run!.bin} exited with ${r.status ?? r.signal}. Do it by hand:`);
  } else if (agent.run && !runnable) {
    log.info(pc.dim(`\`${agent.run.bin}\` isn't on PATH here, so here's what to run or paste:`));
  }
  note(agent.manual, agent.label);
}

// ---- remove saved things ----

/** One place to remove what setup saved. Each removal says exactly what goes and asks first. */
async function removeMenu(address: GitAddress): Promise<void> {
  const config = loadConfig();
  const project = `${address.host}/${address.projectPath}`;
  const items = [
    ...config.llmProfiles.map((p) => ({ value: `llm:${p.name}`, label: `LLM: ${p.name} · ${p.model}`, hint: "the profile and its API key" })),
    ...config.forges.map((f) => ({ value: `forge:${f.host}`, label: `Git host: ${f.host}`, hint: f.host === address.host ? "its token · this project's host" : "its token" })),
    ...(config.sources ?? []).map((s) => ({ value: `source:${s.name}`, label: `Memory repo: ${s.name}`, hint: `${displayUrl(s.url)} · on this machine only` })),
    ...((config.localProjects ?? []).length ? [{ value: "local", label: `"No memory repo" choices (${config.localProjects!.length})`, hint: "the wizard asks again" }] : []),
  ];
  if (items.length === 0) {
    log.info("Nothing saved to remove.");
    return;
  }
  const pick = await ask<string>(select({ message: "Remove which?", options: items }));
  const [kind, ...rest] = pick.split(":");
  const name = rest.join(":");

  if (kind === "llm") {
    if (!(await ask<boolean>(confirm({ message: `Remove LLM profile '${name}' and its saved API key?`, initialValue: false })))) return;
    removeLlmProfile(name);
    log.success(`Removed '${name}'.${loadConfig().defaultLlmProfile ? ` Reviews now use '${loadConfig().defaultLlmProfile}'.` : " Add an LLM before the next review."}`);
  } else if (kind === "forge") {
    const here = name === address.host;
    if (!(await ask<boolean>(confirm({ message: `Remove git host ${name} and its saved token?${here ? " This project is on it: you'll be asked for a token next time." : ""}`, initialValue: false })))) return;
    removeForge(name);
    log.success(`Removed ${name}.`);
  } else if (kind === "source") {
    const db = openDb();
    try {
      const source = getSource(name);
      const unsent = await pendingToSend(db, source).catch(() => 0);
      const waiting = await waitingForMerge(source).catch(() => 0);
      note(
        [
          `Projects using it go back to your own memory: ${source.projects.join(", ") || "(none)"}.`,
          "What came from it is dropped here; your own reviews stay in your DB.",
          `Its local copy (${sourceDir(name)}) is deleted. The repo itself, and what you already sent, are untouched.`,
          ...(unsent ? [pc.yellow(`${unsent} change(s) of yours were never sent and will be lost (sync first to keep them).`)] : []),
          ...(waiting ? [`${waiting} file(s) you sent wait for merge in your merge request; that stays on the git host.`] : []),
        ].join("\n"),
        `Remove memory repo ${name}`,
      );
      if (!(await ask<boolean>(confirm({ message: `Remove memory repo '${name}' from this machine?`, initialValue: false })))) return;
      removeSource(db, name);
      log.success(`Removed memory repo '${name}'.${source.projects.includes(`${project}`.toLowerCase()) ? " This project now uses only your own memory." : ""}`);
    } finally {
      db.close();
    }
  } else if (kind === "local") {
    saveConfig({ ...loadConfig(), localProjects: [] });
    log.success("Cleared. The wizard asks again which memory repo each of those projects uses.");
  }
}

// ---- change type (src/changeType.ts) ----

const CHANGE_TYPE_MODES = {
  label: {
    label: "Label",
    hint: "the review also names it (feature, bugfix, refactor…); you confirm it after. Saved and filterable; the review itself is unchanged. No extra cost.",
  },
  steer: {
    label: "Steer the review",
    hint: "settled before the review (from the title/branch/labels, else one small extra LLM call); you confirm it, then the review gets that type's checks (refactor: no behavior change; bugfix: regression test; …).",
  },
  off: { label: "Off", hint: "no change type." },
} as const;

async function changeTypeMenu(): Promise<void> {
  note(
    Object.values(CHANGE_TYPE_MODES)
      .map((m) => `${pc.bold(m.label)}: ${m.hint}`)
      .join("\n\n"),
    "Change type",
  );
  const current = loadConfig().changeType ?? "label";
  const mode = await ask<keyof typeof CHANGE_TYPE_MODES>(
    select({
      message: "How should Yolont use the change type?",
      initialValue: current,
      options: (Object.keys(CHANGE_TYPE_MODES) as (keyof typeof CHANGE_TYPE_MODES)[]).map((k) => ({ value: k, label: CHANGE_TYPE_MODES[k].label + (k === current ? " (now)" : "") })),
    }),
  );
  saveConfig({ ...loadConfig(), changeType: mode });
  log.success(`Change type: ${CHANGE_TYPE_MODES[mode].label}. CI uses YOLONT_CHANGE_TYPE=${mode} (default label).`);
}

// ---- risk policy (src/risk.ts) ----

function riskLabel(address: GitAddress): string {
  try {
    const p = loadPolicy(resolveProjectFiles(address.host, address.projectPath).policy);
    return p ? (p.mode === "steer" ? "Steer" : "Report") : "Off";
  } catch {
    return "Off";
  }
}

/** Writes policy.yml: the repo's .yolont/ when we're in its checkout (commit it), else this project's settings folder. */
async function riskMenu(address: GitAddress): Promise<void> {
  note(
    "Each PR gets a risk tier from what it changes: red/amber zones, always-high paths\n(CI, migrations…), Yolont's own config, size, and whether the author is trusted.\nThe comment then recommends how many humans should approve (low 0, medium 1, high 2).\nNo LLM call, no score change; your branch protection does the enforcing.",
    "Risk policy",
  );
  const existing = resolveProjectFiles(address.host, address.projectPath).policy;
  let current: Policy | null = null;
  try {
    current = loadPolicy(existing);
  } catch (err) {
    log.warn((err as Error).message);
  }
  const action = await ask(
    select({
      message: existing ? `Risk policy is on (${existing})` : "Risk policy is off",
      options: [
        { value: "set", label: existing ? "Change it" : "Turn on", hint: "trusted authors, always-high paths, approvals" },
        ...(existing ? [{ value: "edit", label: "Edit in $EDITOR" }, { value: "off", label: "Turn off", hint: "deletes the file" }] : []),
        { value: "back", label: "Back" },
      ],
    }),
  );
  if (action === "back") return;
  if (action === "off") {
    if (await ask(confirm({ message: `Delete ${existing}?`, initialValue: false }))) {
      rmSync(existing!);
      log.success("Risk policy off.");
    }
    return;
  }

  let raw: string;
  if (action === "edit") {
    raw = editInEditor(readFileSync(existing!, "utf8"), "policy.yml");
  } else {
    const mode = await ask<Policy["mode"]>(
      select({
        message: "What should the tier do?",
        initialValue: current?.mode ?? "report",
        options: [
          { value: "report", label: "Report", hint: "show the tier and recommended approvals; the review is unchanged" },
          { value: "steer", label: "Steer", hint: "also: low-risk PRs get a quick review (fewer categories, cheaper)" },
        ],
      }),
    );
    let quick = current?.quick.categories ?? ["security", "conventions"];
    if (mode === "steer") {
      const rubricPath = resolveProjectFiles(address.host, address.projectPath).rubric;
      const names = loadRubric(rubricPath).categories.filter((c) => c.type === "llm" || c.type === "hybrid").map((c) => c.name);
      quick = await ask(
        multiselect({
          message: "Quick review checks only these (none = no LLM call for low-risk PRs; the rest stay out of the score)",
          options: names.map((n) => ({ value: n, label: n })),
          initialValues: quick.filter((n) => names.includes(n)),
          required: false,
        }),
      );
    }
    const host = bareHost(address.host);
    const known = [...new Set(listAuthors(openDb()).filter((a) => bareHost(a.host) === host).map((a) => a.username))];
    const picked = known.length
      ? await ask(
          autocompleteMultiselect({
            message: "Trusted authors: only they can get the low tier (no human needed). Type to filter, Space to pick.",
            options: known.map((u) => ({ value: u, label: u })),
            initialValues: (current?.trusted_authors ?? []).filter((u) => known.includes(u)),
            required: false,
          }),
        )
      : [];
    const others = (current?.trusted_authors ?? []).filter((u) => !known.includes(u));
    const extra = await askLine(
      text({ message: "More trusted authors (comma-separated, optional)", initialValue: others.join(", "), placeholder: "alice, bob" }),
    );
    const paths = await askLine(
      text({
        message: "Always-high paths (comma-separated globs)",
        initialValue: (current?.always_high ?? DEFAULT_ALWAYS_HIGH).join(", "),
      }),
    );
    const a = current?.approvals ?? { low: 0, medium: 1, high: 2 };
    const appr = await askLine(
      text({
        message: "Recommended human approvals for low, medium, high",
        initialValue: `${a.low}, ${a.medium}, ${a.high}`,
        validate: (v) => (/^\s*[0-5]\s*,\s*[0-5]\s*,\s*[0-5]\s*$/.test(v ?? "") ? undefined : "three numbers 0-5, e.g. 0, 1, 2"),
      }),
    );
    const split = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);
    const [low, medium, high] = split(appr).map(Number) as [number, number, number];
    raw = renderPolicyYaml({ mode, quick: { categories: quick }, trusted_authors: [...new Set([...(picked as string[]), ...split(extra)])], always_high: split(paths), approvals: { low, medium, high } });
    if ((picked as string[]).length + split(extra).length === 0) log.warn("No trusted authors: every PR is at least medium (one human).");
  }

  try {
    parsePolicy(raw);
  } catch (err) {
    if (err instanceof PolicyError) {
      log.error(err.message);
      return;
    }
    throw err;
  }
  const repoDir = repoYolontDir(address.projectPath);
  const dir = existing ? dirname(existing) : (repoDir ?? resolveProjectFiles(address.host, address.projectPath).dir);
  mkdirSync(dir, { recursive: true });
  const out = join(dir, "policy.yml");
  writeFileSync(out, raw);
  log.success(repoDir && out.startsWith(repoDir) ? `Saved ${out}. Commit it so CI uses it too.` : `Saved ${out}. Commit it as .yolont/policy.yml (or sync the memory repo) so CI uses it too.`);
}

// ---- memory repos ----

const describeStatus = (st: SourceStatus) =>
  st.error
    ? pc.yellow(`couldn't reach it: ${st.error}`)
    : [
        st.incoming + st.outgoing === 0 && "up to date",
        st.incoming && `${st.incoming} update(s) from the team to get`,
        st.outgoing && `${st.outgoing} change(s) of yours to send`,
        st.waiting && `${st.waiting} file(s) waiting for merge`,
      ]
        .filter(Boolean)
        .join(" · ");

async function checkAll(sources: SourceConfig[] = loadConfig().sources ?? []): Promise<{ source: SourceConfig; status: SourceStatus }[]> {
  if (sources.length === 0) return [];
  const s = spinner();
  s.start("Checking memory repo");
  const db = openDb();
  try {
    const out = [];
    for (const source of sources) out.push({ source, status: await checkSource(db, source) });
    s.stop("Memory repo checked");
    return out;
  } finally {
    db.close();
  }
}

/** Get and/or send, then say what happened. Errors are shown, never thrown: memory sync must not block a review. */
async function runSync(source: SourceConfig, mode: "sync" | "pull"): Promise<void> {
  const s = spinner();
  s.start(mode === "sync" ? `Syncing ${source.name}` : `Getting updates from ${source.name}`);
  const db = openDb();
  try {
    const r: ImportResult & Partial<SyncResult> = mode === "sync" ? await syncSource(db, source) : await pullSource(db, source);
    const sent = r.sent !== undefined ? `, sent ${r.sent} record(s)${r.deletedShared ? `, removed ${r.deletedShared}` : ""}` : "";
    s.stop(`${source.name}: got ${r.imported} record(s)${r.removed ? `, ${r.removed} removed` : ""}${r.restored ? `, restored ${r.restored} of yours` : ""}${sent}`);
    if (r.review) {
      log.info(`${r.review.waiting} file(s) wait for a maintainer to merge into ${r.review.target}${r.review.url ? `: ${r.review.url}` : ""}`);
      if (r.review.note) log.warn(r.review.note);
    }
    if (r.rejected.length) log.warn(`Skipped ${r.rejected.length} file(s) that don't belong where they are (e.g. ${r.rejected[0]}).`);
  } catch (err) {
    s.error(`${source.name}: not synced`);
    log.error((err as Error).message);
  } finally {
    db.close();
  }
}

/**
 * "Memory repo · frontend · 2 to send" (yellow: not sent yet), else "· 80 waiting for merge" (cyan:
 * sent, a maintainer hasn't merged it). Counted locally, so a review just done shows up without a fetch.
 */
async function teamMenuLabel(address: GitAddress): Promise<string> {
  const source = sourceFor(address.host, address.projectPath);
  if (!source) return `Memory repo${pc.dim(" (none: only your own)")}`;
  const db = openDb();
  try {
    const n = await pendingToSend(db, source);
    const waiting = n ? 0 : await waitingForMerge(source);
    return `Memory repo · ${source.name}${n ? pc.yellow(` · ${n} to send`) : waiting ? pc.cyan(` · ${waiting} waiting for merge`) : ""}`;
  } catch {
    return `Memory repo · ${source.name}`;
  } finally {
    db.close();
  }
}

/** After the project address: its memory repo (asked once, saved), then what's waiting in it. */
async function memoryStep(address: GitAddress): Promise<void> {
  let source = sourceFor(address.host, address.projectPath);
  if (!source && !isKeptLocal(address.host, address.projectPath)) source = (await chooseMemoryRepo(address)) ?? undefined;
  if (source) await offerSync(source, true);
}

async function offerSync(source: SourceConfig, quietIfUpToDate: boolean): Promise<void> {
  const { status } = (await checkAll([source]))[0]!;
  log.info(`Memory repo ${pc.bold(source.name)}: ${describeStatus(status)}`);
  if (status.error || (quietIfUpToDate && status.incoming + status.outgoing === 0)) return;
  const choice = await ask<string>(
    select({
      message: `Sync ${source.name} now?`,
      options: [
        { value: "sync", label: "Get updates and send mine" },
        { value: "pull", label: "Only get the team's updates" },
        { value: "later", label: quietIfUpToDate ? "Later" : "Back" },
      ],
    }),
  );
  if (choice !== "later") await runSync(source, choice as "sync" | "pull");
}

/** Connects a new memory repo on `host`; null when cancelled or it failed (the error is shown). */
async function connectSource(host: string): Promise<SourceConfig | null> {
  note(
    `A git repo on ${host} that holds Yolont memory for some of your projects: reviews, corrections,\nmemory, conventions and zones. Create an empty private repo (members need read + write), then paste its address.\nProtect main if changes should come in as merge requests; or switch the repo to\n"straight to main" later under Memory repo, so every review is shared on the next sync.\nOnly projects you choose use it, and gitleaks checks everything before it's sent.`,
    "Memory repo",
  );
  const url = await askLine<string>(
    text({
      message: `Memory repo address (on ${host})`,
      placeholder: `git@${host}:team/yolont-memory.git`,
      validate: (v) => {
        const a = v?.trim() ? parseGitAddress(v.trim()) : null;
        if (!a) return "A git address, like git@host:group/repo.git";
        return bareHost(a.host) === bareHost(host) ? undefined : `That's on ${a.host}; this project is on ${host} (an ssh host alias? add it with: yolont source add <name> <address> --host ${host})`;
      },
    }),
  );
  const taken = new Set((loadConfig().sources ?? []).map((s) => s.name));
  const name = await askLine<string>(
    text({ message: "Short name for it", placeholder: "frontend", validate: (v) => (!/^[a-z0-9][a-z0-9-]*$/.test(v ?? "") ? "lowercase letters, digits, '-'" : taken.has(v!) ? "Already used" : undefined) }),
  );
  const member = loadConfig().member?.name ?? (await askLine<string>(text({ message: "Your name in memory repos", initialValue: userInfo().username })));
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

/**
 * Which memory repo a project uses. Only repos on the project's own host are offered; choosing
 * another switches (what came from the old one is dropped here, it stays in its repo).
 */
async function chooseMemoryRepo(address: GitAddress): Promise<SourceConfig | null> {
  const project = `${address.host}/${address.projectPath}`;
  const current = sourceFor(address.host, address.projectPath);
  const onHost = sourcesForHost(address.host);
  const elsewhere = (loadConfig().sources ?? []).length - onHost.length;
  if (elsewhere) log.message(pc.dim(`${elsewhere} memory repo(s) on other hosts aren't offered: a project only uses one on its own git host.`));
  const pick = await ask<string>(
    select({
      message: `Memory repo for ${project}`,
      options: [
        ...onHost.map((s) => ({ value: s.name, label: s.name === current?.name ? `${s.name} (now)` : s.name, hint: displayUrl(s.url) })),
        { value: "new", label: `Add a memory repo on ${address.host}` },
        { value: "none", label: "None: only my own memory for this project" },
      ],
    }),
  );
  if (pick === current?.name) return current;
  const db = openDb();
  try {
    if (pick === "none") {
      stopUsing(db, address.host, address.projectPath);
      keepLocal(address.host, address.projectPath);
      log.info(`${project}: only your own memory. Change it any time under "Memory repo".`);
      return null;
    }
    const target = pick === "new" ? await connectSource(address.host) : getSource(pick);
    if (!target) return current ?? null;
    if (current) stopUsing(db, address.host, address.projectPath);
    const { copied, kept } = await shareProject(target.name, address.host, address.projectPath);
    log.success(`${project} now uses ${target.name}${current ? ` (was ${current.name})` : ""}.`);
    if (copied.length) log.success(`Moved into ${target.name}: ${copied.join(", ")}`);
    if (kept.length) log.warn(`${target.name} already has ${kept.join(", ")}: its version is used. Yours stays in ~/.config/yolont.`);
    return getSource(target.name);
  } catch (err) {
    log.error((err as Error).message);
    return current ?? null;
  } finally {
    db.close();
  }
}

async function teamMenu(address: GitAddress): Promise<void> {
  const source = sourceFor(address.host, address.projectPath);
  if (!source) {
    const chosen = await chooseMemoryRepo(address);
    if (chosen) await offerSync(chosen, false);
    return;
  }
  const mode = await sendingMode(source).catch(() => null);
  const sendsVia = (review: boolean) => (review ? "through merge requests" : "straight to main");
  const mine = mode?.mine ? mode.mine === "review" : mode?.team;
  const choice = await ask<string>(
    select({
      message: `Memory repo ${source.name}`,
      options: [
        { value: "sync", label: "Sync now" },
        { value: "mode", label: `Sending: ${sendsVia(mine ?? true)}`, hint: mode?.mine ? "your choice, on this machine only" : "the team's default" },
        { value: "switch", label: "Switch to another memory repo (or none)" },
        { value: "back", label: "Back" },
      ],
    }),
  );
  if (choice === "sync") await offerSync(source, false);
  if (choice === "mode") await sendingMenu(source, mode?.team ?? true);
  if (choice === "switch") {
    const chosen = await chooseMemoryRepo(address);
    if (chosen && chosen.name !== source.name) await offerSync(chosen, false);
  }
}

/** Your own sending mode for this memory repo (config.yaml, never synced); each member picks theirs. */
async function sendingMenu(source: SourceConfig, team: boolean): Promise<void> {
  const choice = await ask<"direct" | "review" | "team">(
    select({
      message: `How should your changes reach ${source.name}?`,
      initialValue: source.sending ?? "team",
      options: [
        { value: "direct", label: "Straight to main", hint: "teammates get each review on their next sync; needs push rights on main" },
        { value: "review", label: "Through merge requests", hint: "your changes wait until a maintainer merges them" },
        { value: "team", label: `The team's default (${team ? "merge requests" : "straight to main"})`, hint: "review: in the repo's yolont-source.yaml" },
      ],
    }),
  );
  setSending(source.name, choice === "team" ? null : choice);
  log.success(`Saved on this machine only: you send ${choice === "team" ? `as the team does (${team ? "merge requests" : "straight to main"})` : choice === "direct" ? "straight to main" : "through merge requests"}. Others choose their own.`);
  if (choice === "direct") log.message(pc.dim("If main is protected, the push is refused and sync tells you; ask for push rights (GitLab: Settings → Repository → Protected branches) or pick merge requests."));
  await runSync(getSource(source.name), "sync");
}

function parseAddress(s: string | undefined): GitAddress | null {
  if (!s?.trim()) return null;
  // "github.com/owner/repo" pasted without a scheme
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s.trim()) || s.includes("@") ? s : `https://${s.trim()}`;
  return parseGitAddress(withScheme, gitlabBases());
}

// ---- step 1: forge ----

/**
 * "fetch failed" alone hides why: the real reason (DNS, timeout, TLS refused, proxy) is in
 * `cause`. Network failures also get a hint, since a VPN or proxy is the usual culprit.
 */
export function describeFetchError(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  const cause = e.cause?.code ?? e.cause?.message;
  if (!cause) return e.message;
  const hint =
    /ENOTFOUND|EAI_AGAIN/.test(cause) ? "the host name doesn't resolve" :
    /ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/.test(cause) ? "no answer (blocked, or needs a VPN?)" :
    /ECONNREFUSED|ECONNRESET/.test(cause) ? "the connection was refused or dropped" :
    /SSL|TLS|CERT/i.test(cause) ? "the secure connection was refused (often a VPN/proxy or a region block)" : "";
  return `${e.message} (${cause}${hint ? `: ${hint}` : ""}). Can you open the host in a browser from this machine?`;
}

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
      s.stop(pc.red(`Check failed: ${describeFetchError(err)}`));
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
  const dir = mkdtempSync(join(tmpdir(), "yolont-edit-"));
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
  // No checkout: the repo may still have a committed .yolont/conventions.md (what CI reads).
  const repoPath = [".yolont/conventions.md", ".ethos/conventions.md"].find((f) => files.includes(f));
  const repoFile = !local && source && repoPath ? await source.read(repoPath).catch(() => null) : null;

  for (;;) {
    const how = await ask(
      select({
        message: "Conventions for this project",
        options: [
          ...(repoFile ? [{ value: "repo", label: "Use the repo's .yolont/conventions.md", hint: "what CI uses" }] : []),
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

/** Show → approve / edit / regenerate; the line cap (conventionsMaxLines) is enforced here, on save. */
async function approve(host: string, path: string, text0: string, summary: string, regen: (() => Promise<{ conventions: string; summary: string } | null>) | null): Promise<void> {
  let draft = text0;
  if (!draft.trim()) draft = editInEditor("# Team Conventions\n\n");
  if (summary) note(summary, "What Yolont understood");
  for (;;) {
    const n = lineCount(draft);
    const max = conventionsMaxLines();
    const over = n > max;
    const choice = await ask(
      select({
        message: `Conventions — ${over ? pc.red(`${n}/${max}`) : `${n}/${max}`} lines`,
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
        if (next.summary) note(next.summary, "What Yolont understood");
      }
    } else {
      const out = saveConventions(host, path, draft);
      log.success(`Saved ${out}. Commit it as .yolont/conventions.md to share it with the team and CI.`);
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
  const repoPath = [".yolont/zones.yaml", ".ethos/zones.yaml"].find((f) => files.includes(f));
  const repoFile = !local && source && repoPath ? await source.read(repoPath).catch(() => null) : null;
  const draft = draftZones(files, stack);
  const draftYaml = renderZonesYaml(draft.zones, draft.templates);
  if (draft.zones.length) {
    note(
      draft.zones.map((z) => `${LEVEL_COLOR[z.level](z.level.padEnd(5))} ${z.id.padEnd(20)} ${String(draft.matched[z.id]).padStart(4)} files  ${pc.dim(z.paths.slice(0, 3).join(" ") + (z.paths.length > 3 ? " …" : ""))}`).join("\n"),
      `Zones drafted from ${draft.templates.join(" + ")}`,
    );
  } else if (source) log.info("No template zone matches this repo's files.");

  const llm = llmOrNull();
  let raw: string | null = null;
  while (raw === null) {
    const how = await ask(
      select({
        message: "Zones mark where a mistake costs more, so reviews call it out. Optional.",
        options: [
          ...(repoFile ? [{ value: "repo", label: "Use the repo's .yolont/zones.yaml", hint: "what CI uses" }] : []),
          ...(draft.zones.length ? [{ value: "save", label: "Save this draft" }, { value: "edit", label: "Edit the draft in $EDITOR first" }] : [{ value: "edit", label: "Write zones in $EDITOR" }]),
          ...(llm && files.length ? [{ value: "gen", label: "Generate with the LLM", hint: "sends the folder tree + conventions, no code" }] : []),
          { value: "skip", label: "No zones for this project", hint: "won't ask again" },
        ],
      }),
    );
    if (how === "skip") {
      skipZones(host, projectPath);
      log.info("No zones. Add them later with `yolont zones generate`.");
      return;
    }
    if (how === "gen") raw = await generateZonesFlow(files, stack, `${host}/${projectPath}`, currentConventions(host, projectPath).path, llm!);
    else raw = how === "repo" ? repoFile! : how === "save" ? draftYaml : editInEditor(draft.zones.length ? draftYaml : renderZonesYaml([]), "zones.yaml");
  }
  await saveZonesLoop(host, projectPath, raw, cur.graph);
  if (local && stack.some((t) => t === "node" || t === "typescript")) {
    log.info(`For import-aware matching (files a red zone pulls in): yolont zones graph ${projectPath} --repo ${local}`);
  }
}

/** LLM zones from the folder tree (+ conventions): pruned to real files, then save / edit / again. null = back to the menu. */
async function generateZonesFlow(files: string[], stack: string[], project: string, conventionsPath: string | null, llm: NonNullable<ReturnType<typeof llmOrNull>>): Promise<string | null> {
  const conventions = conventionsPath && existsSync(conventionsPath) ? readFileSync(conventionsPath, "utf8") : undefined;
  if (!(await ask(confirm({ message: `Send the folder tree${conventions ? " and this project's conventions" : ""} to the LLM? No file contents; gitleaks scans it first.`, initialValue: true })))) return null;
  const prompt = zonesPrompt(project, stack, dirTree(files, 300), conventions);
  const scan = await scanDiffForSecrets(prompt);
  if (scan.findings.length) {
    log.error(`gitleaks flagged the prompt (${scan.findings.map((f) => f.ruleId).join(", ")}): not sending. Check the conventions file.`);
    return null;
  }
  if (scan.scannerFailed) {
    log.warn(`gitleaks couldn't run (${scan.scannerError}).`);
    if (!(await ask(confirm({ message: "Send without a secrets scan?", initialValue: false })))) return null;
  }
  for (;;) {
    const s = spinner();
    s.start("Generating zones");
    let raw: string;
    try {
      raw = await generateZones(llm, prompt);
      s.stop("Draft ready");
    } catch (err) {
      s.stop(pc.red(`Generation failed: ${(err as Error).message}`));
      return null;
    }
    let yaml0 = raw;
    try {
      const k = keepMatching(parseZones(raw), files);
      if (k.dropped.length) log.warn(`Dropped globs that match no file: ${k.dropped.join(", ")}`);
      if (k.zones.length) {
        note(k.zones.map((z) => `${LEVEL_COLOR[z.level](z.level.padEnd(5))} ${z.id.padEnd(20)} ${String(k.matched[z.id]).padStart(4)} files  ${pc.dim(z.paths.slice(0, 3).join(" ") + (z.paths.length > 3 ? " …" : ""))}`).join("\n"), "Zones from the LLM");
        yaml0 = renderZonesYaml(k.zones);
      } else log.warn("None of the LLM's zones match this repo's files.");
    } catch (err) {
      log.warn(`The LLM's answer isn't valid zones YAML: ${(err as Error).message}`);
    }
    const next = await ask(
      select({
        message: "LLM zones",
        options: [{ value: "save", label: "Save" }, { value: "edit", label: "Edit in $EDITOR first" }, { value: "again", label: "Generate again" }, { value: "back", label: "Back" }],
      }),
    );
    if (next === "save") return yaml0;
    if (next === "edit") return editInEditor(yaml0, "zones.yaml");
    if (next === "back") return null;
  }
}

/** Validation errors loop back to the editor; nothing invalid is ever written. */
async function saveZonesLoop(host: string, path: string, raw: string, graph: string | null): Promise<void> {
  for (;;) {
    try {
      const out = saveZones(host, path, raw);
      if (!out) {
        log.info("No zones defined, so none saved (won't ask again). Add them later with `yolont zones generate`.");
        return;
      }
      log.success(`Saved ${out}. Commit it as .yolont/zones.yaml to share it with the team and CI.`);
      if (graph) log.warn(`${graph} was built for the old zones — rebuild it with \`yolont zones graph\`.`);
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
  } else {
    const weights = choice === "__custom" ? await customWeights(cur.weights) : { ...WEIGHT_PRESETS[choice]!.weights };
    const out = saveWeights(host, path, weights);
    log.success(`Saved ${out}`);
  }
  await roundsStep(host, path);
  await verifyStep(host, path);
}

/** CI re-review cap (rubric `rereview.max_rounds`): each push to a PR is a round. */
async function roundsStep(host: string, path: string): Promise<void> {
  const cur = currentWeights(host, path);
  const presets = [0, 3, 5];
  const v = await ask(
    select({
      message: "Re-reviews per PR in CI (each push is a round)",
      initialValue: String(cur.maxRounds),
      options: [
        { value: "0", label: "No limit", hint: "every push gets a review; repeats are tagged \"still open\", not re-reported" },
        { value: "3", label: "3 rounds", hint: "recommended with coding agents: stops review loops and LLM spend" },
        { value: "5", label: "5 rounds" },
        ...(presets.includes(cur.maxRounds) ? [] : [{ value: String(cur.maxRounds), label: `${cur.maxRounds} rounds (current)` }]),
      ],
    }),
  );
  const n = Number(v);
  if (n === cur.maxRounds) return;
  const out = saveWeights(host, path, cur.weights, undefined, n);
  log.success(`Saved ${out}. Commit it as .yolont/rubric.yml: the round limit only applies in CI.`);
}

async function verifyStep(host: string, path: string): Promise<void> {
  const cur = currentWeights(host, path);
  const v = await ask(
    select({
      message: "Check findings before they count? (a second LLM pass drops findings it can't confirm in the diff)",
      initialValue: String(cur.verifyVoters),
      options: [
        { value: "0", label: "Off", hint: "every finding counts; no extra cost" },
        { value: "1", label: "1 checker", hint: "+1 LLM call per review; style-only findings become nits (half penalty)" },
        { value: "2", label: "2 checkers", hint: "+2 calls; a finding needs one checker to agree. Best with `verifyProfiles` (two different models)" },
        ...(["0", "1", "2"].includes(String(cur.verifyVoters)) ? [] : [{ value: String(cur.verifyVoters), label: `${cur.verifyVoters} checkers (current)` }]),
      ],
    }),
  );
  const n = Number(v);
  if (n === cur.verifyVoters) return;
  const out = saveWeights(host, path, cur.weights, undefined, undefined, n);
  log.success(`Saved ${out}. Commit it as .yolont/rubric.yml so CI checks findings too.`);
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
