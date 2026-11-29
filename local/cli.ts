import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openDb } from "./db/client.js";
import { findProjectId, stampLegacyProjectHost } from "./db/repo.js";
import { runBackfill } from "./mining/backfill.js";
import { runDistill } from "./memory/distill.js";
import { runInteractiveReview } from "./review/interactiveReview.js";
import { runSyncReplies } from "./review/syncReplies.js";
import { startDashboard } from "./backoffice/server.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { password } from "@clack/prompts";
import { resolveProjectFiles } from "./conventions/resolve.js";
import { defaultForgeHost, forgeFor, parseChange } from "./forge.js";
import { runSetup } from "./setup/wizard.js";
import type { Step } from "./setup/state.js";
import type { ForgeClient, ProjectRef } from "../src/forge/types.js";
import { applyConfigToEnv, CONFIG_PATH, forgeUrl, loadConfig, saveConfig } from "./config/config.js";
import { importEnv } from "./config/importEnv.js";
import { CREDENTIALS_PATH, deleteSecret, getSecret, maskSecret, secretBackend, setSecret } from "./config/secrets.js";
import { migrateLegacyState } from "./legacyMigrate.js";
import { addSource, displayUrl, getSource, pullSource, shareProject, sourceDir, syncSource } from "./sync/source.js";
import { parseGitAddress } from "../src/forge/index.js";
import { bareHost } from "./paths.js";
import { buildZoneGraph } from "./zones/graph.js";
import { loadZones, renderZonesMermaid } from "../src/zones/zones.js";

// Precedence: shell env > ~/.config/ethos (config.yaml + secrets). An old .env is moved in
// once with `ethos config import-env <path>`.

/** `<MR/PR URL>` or legacy `<project-id> <mr-iid>` (on the default forge). */
function changeArgs(positionals: string[], usage: string): { forge: ForgeClient; project: ProjectRef; mrIid: number } {
  const ref = positionals[0] ? parseChange(positionals[0]) : null;
  if (ref) return { forge: forgeFor(ref.host, ref.type), project: ref.projectPath, mrIid: ref.number };
  const project = Number(positionals[0]);
  const mrIid = Number(positionals[1]);
  if (!project || !mrIid) throw new Error(`Usage: ${usage}`);
  return { forge: forgeFor(defaultForgeHost()), project, mrIid };
}

/** `<project-id | group/project>` on `--host` (default forge). */
function projectArg(arg: string | undefined, host: string | undefined, usage: string): { forge: ForgeClient; project: ProjectRef } {
  if (!arg) throw new Error(`Usage: ${usage}`);
  return { forge: forgeFor(host ?? defaultForgeHost()), project: /^\d+$/.test(arg) ? Number(arg) : arg };
}

/** `ethos config …` — inspect and fill ~/.config/ethos. The setup wizard (Phase 2) builds on this. */
async function runConfigCommand(args: string[]): Promise<void> {
  const [sub, arg] = args;
  const config = loadConfig();
  if (sub === "import-env") {
    if (!arg) throw new Error("Usage: ethos config import-env <path to .env>");
    const path = resolve(arg);
    if (!existsSync(path)) throw new Error(`No env file at ${path}`);
    const { config: next, secrets, skipped } = importEnv(parseEnv(readFileSync(path, "utf8")), config);
    for (const [name, value] of Object.entries(secrets)) setSecret(name, value);
    saveConfig(next);
    console.log(`Wrote ${CONFIG_PATH}; ${Object.keys(secrets).length} secret(s) saved to ${secretBackend()}.`);
    for (const s of skipped) console.log(`  skipped: ${s}`);
    console.log(`Secrets are now in ${secretBackend()}: delete ${path} once \`ethos config show\` looks right.`);
    return;
  }
  if (sub === "set-secret" || sub === "delete-secret") {
    if (!arg) throw new Error(`Usage: ethos config ${sub} <forge:<host> | llm:<profile> | jev>`);
    if (sub === "delete-secret") {
      deleteSecret(arg);
      console.log(`Deleted ${arg}.`);
      return;
    }
    const value = await password({ message: `Value for ${arg}` });
    if (typeof value !== "string" || !value.trim()) return;
    setSecret(arg, value.trim());
    console.log(`Saved ${arg} to ${secretBackend()}.`);
    return;
  }
  if (sub && sub !== "show") throw new Error("Usage: ethos config [show | import-env <path> | set-secret <name> | delete-secret <name>]");

  console.log(`Config:  ${CONFIG_PATH}${existsSync(CONFIG_PATH) ? "" : " (not created yet)"}`);
  console.log(`Secrets: ${secretBackend()}${secretBackend() === "keychain" ? "" : ` — ${CREDENTIALS_PATH}`}`);
  console.log("\nForges:");
  for (const f of config.forges) console.log(`  ${f.host === config.defaultForge ? "*" : " "} ${f.host}  ${f.type}  ${forgeUrl(f)}  token ${maskSecret(getSecret(`forge:${f.host}`))}`);
  console.log("\nLLM profiles:");
  for (const p of config.llmProfiles)
    console.log(`  ${p.name === config.defaultLlmProfile ? "*" : " "} ${p.name}  ${p.provider}  ${p.model}${p.baseUrl ? `  ${p.baseUrl}` : ""}  key ${p.provider === "ollama" ? "(none needed)" : maskSecret(getSecret(`llm:${p.name}`))}`);
  console.log(`\nJev: key ${maskSecret(getSecret("jev"))}${config.jev?.disabled ? " (disabled)" : ""}`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "config") return runConfigCommand(rest);
  applyConfigToEnv(loadConfig());
  // ponytail: legacy data has no host, so it's assumed to belong to CI_SERVER_URL; drop with the DB host migration.
  // Only into the default dirs: a sandbox (ETHOS_CONFIG_DIR / ETHOS_DATA_DIR, e.g. a fresh-setup
  // test) must never get a copy of the old install-dir DB — it holds colleagues' review data.
  const sandboxed = !!(process.env.ETHOS_CONFIG_DIR || process.env.ETHOS_DATA_DIR);
  const migrated = sandboxed ? [] : migrateLegacyState(process.env.CI_SERVER_URL);
  if (migrated.length > 0) console.error(`[ethos] copied pre-Ethos data to the user dirs:\n${migrated.map((p) => `  ${p}`).join("\n")}`);
  // Must run before any upsertProject: a host-less legacy row never conflicts (NULL), so it'd be duplicated.
  if (process.env.CI_SERVER_URL) {
    const db = openDb();
    const stamped = stampLegacyProjectHost(db, process.env.CI_SERVER_URL);
    db.close();
    if (stamped > 0) console.error(`[ethos] ${stamped} pre-Ethos project(s) assigned to ${process.env.CI_SERVER_URL}.`);
  }

  // Bare `ethos` in a terminal: ask for whatever setup is missing, then pick a PR to review.
  if (!command && process.stdin.isTTY) return runSetup({ review: true });

  switch (command) {
    case "setup": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { step: { type: "string", multiple: true } } });
      const steps = values.step as Step[] | undefined;
      const bad = steps?.find((s) => !["forge", "llm", "conventions", "zones", "weights"].includes(s));
      if (bad) throw new Error(`Unknown step '${bad}' — one of: forge, llm, conventions, zones, weights`);
      if (!process.stdin.isTTY) throw new Error("setup is interactive — run it in a terminal.");
      await runSetup({ address: positionals[0], steps, all: !steps });
      return;
    }

    case "conventions": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { repo: { type: "string" } } });
      const action = positionals[0];
      if (action !== "generate" && action !== "edit") throw new Error("Usage: ethos conventions generate|edit [<git address | MR/PR URL>] [--repo <checkout>]");
      if (!process.stdin.isTTY) throw new Error("conventions is interactive — run it in a terminal.");
      await runSetup({ address: positionals[1], steps: ["conventions"], conventions: action, repo: values.repo && resolve(values.repo) });
      return;
    }

    case "backfill": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          host: { type: "string" },
          "max-mrs": { type: "string", default: "1000" },
          "with-llm": { type: "boolean", default: false },
          zones: { type: "boolean", default: false },
        },
      });
      await runBackfill({
        ...projectArg(positionals[0], values.host, "ethos backfill <project-id | group/project> [--host h] [--max-mrs 1000] [--with-llm] [--zones]"),
        maxMrs: Number(values["max-mrs"]),
        withLlm: Boolean(values["with-llm"]),
        zones: Boolean(values.zones),
      });
      return;
    }

    case "review": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          "pipeline-id": { type: "string" },
          focus: { type: "string" },
        },
      });
      // No target: same as bare `ethos` — setup check, then the open-PR picker.
      if (positionals.length === 0) {
        if (!process.stdin.isTTY) throw new Error('Usage: ethos review <MR/PR URL> | <project-id> <mr-iid> [--pipeline-id N] [--focus "..."]');
        return runSetup({ review: true });
      }
      await runInteractiveReview({
        ...changeArgs(positionals, 'ethos review <MR/PR URL> | <project-id> <mr-iid> [--pipeline-id N] [--focus "..."]'),
        pipelineId: values["pipeline-id"] ? Number(values["pipeline-id"]) : undefined,
        reviewerFocus: values.focus,
      });
      return;
    }

    case "sync-replies": {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
      await runSyncReplies(changeArgs(positionals, "ethos sync-replies <MR/PR URL> | <project-id> <mr-iid>"));
      return;
    }

    case "distill": {
      const { values } = parseArgs({
        args: rest,
        options: {
          author: { type: "string" },
          project: { type: "string" },
          host: { type: "string" },
        },
      });
      const db = openDb();
      // --project is the forge's project id (as everywhere on the CLI); memory is keyed by Ethos's own id.
      const projectId = values.project ? findProjectId(db, values.host ?? defaultForgeHost(), values.project) : undefined;
      if (values.project && projectId === undefined) throw new Error(`Project ${values.project} isn't in the DB yet — review or backfill it first.`);
      const author = values.author ? { host: bareHost(values.host ?? defaultForgeHost()), username: values.author } : undefined;
      await runDistill(db, { author, projectId });
      db.close();
      return;
    }

    case "panel":
    case "dashboard": {
      const { values } = parseArgs({
        args: rest,
        options: {
          port: { type: "string", default: "4173" },
        },
      });
      // Clients are made per finding's host on demand; a host without a token fails that sync only.
      await startDashboard({ port: Number(values.port), forgeFor: (host) => forgeFor(host) });
      return;
    }

    case "zones": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { repo: { type: "string" }, host: { type: "string" } } });
      if (positionals[0] === "generate" || positionals[0] === "edit") {
        if (!process.stdin.isTTY) throw new Error("zones generate|edit is interactive — run it in a terminal.");
        await runSetup({ address: positionals[1], steps: ["zones"], zones: positionals[0], repo: values.repo && resolve(values.repo) });
        return;
      }
      const graphMode = positionals[0] === "graph";
      const projectPath = graphMode ? positionals[1] : positionals[0];
      if (!projectPath || (graphMode && !values.repo)) {
        throw new Error("Usage: ethos zones <group/project> | ethos zones graph <group/project> --repo <checkout>");
      }
      const files = resolveProjectFiles(values.host ?? defaultForgeHost(), projectPath);
      const zones = files.zones ? loadZones(files.zones) : null;
      if (!zones) throw new Error(`No zones.yaml in .ethos/ or ${files.dir}`);
      if (!graphMode) {
        console.log(renderZonesMermaid(zones));
        return;
      }
      console.log(`[zones] building import graph of ${values.repo} (can take a while on big repos)…`);
      const graph = await buildZoneGraph(values.repo!, zones);
      mkdirSync(files.dir, { recursive: true });
      const out = join(files.dir, "zones.graph.json");
      writeFileSync(out, `${JSON.stringify(graph, null, 2)}\n`);
      for (const [id, files] of Object.entries(graph.reachable)) console.log(`  ${id}: ${files.length} file(s) reachable via import`);
      console.log(`[zones] wrote ${out}${graph.sha ? ` (@ ${graph.sha.slice(0, 8)})` : ""} — for CI, commit it to the target repo as .ethos/zones.graph.json`);
      return;
    }

    case "source": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { source: { type: "string" }, name: { type: "string" } } });
      const [action, a, b] = positionals;
      if (action === "add" && a && b) {
        const source = await addSource(a, b, values.name);
        console.log(`Connected '${source.name}' (${sourceDir(source.name)}). Share a project with: ethos source share <git address>`);
        return;
      }
      if (action === "share" && a) {
        const address = parseGitAddress(a, loadConfig().forges.filter((f) => f.type === "gitlab" && f.url).map(forgeUrl));
        if (!address) throw new Error(`Not a git address: ${a}`);
        const source = getSource(values.source);
        const { copied, kept } = await shareProject(source.name, address.host, address.projectPath);
        console.log(`${address.host}/${address.projectPath} is shared through '${source.name}'.${copied.length ? ` Moved in: ${copied.join(", ")}.` : ""}${kept.length ? ` The team's ${kept.join(", ")} kept (yours stays in the user dir).` : ""} Run \`ethos sync\` to send.`);
        return;
      }
      if (action === "ls" || !action) {
        const config = loadConfig();
        if (!config.sources?.length) console.log("No team data repos. Add one: ethos source add <name> <git-url>");
        for (const src of config.sources ?? []) console.log(`${src.name}  ${displayUrl(src.url)}\n  you share: ${src.projects.join(", ") || "(nothing yet)"}`);
        if (config.member) console.log(`\nYou are '${config.member.name}' (records folder ${config.member.id}).`);
        return;
      }
      throw new Error("Usage: ethos source add <name> <git-url> [--name <your name>] | ethos source share <git address> [--source <name>] | ethos source ls");
    }

    case "sync": {
      const { values } = parseArgs({ args: rest, options: { source: { type: "string" }, pull: { type: "boolean", default: false } } });
      // No --source: every repo in turn; one failing doesn't stop the others.
      const sources = values.source ? [getSource(values.source)] : (loadConfig().sources ?? []);
      if (sources.length === 0) getSource();
      const db = openDb();
      let failed = 0;
      try {
        for (const source of sources) {
          try {
            const r: Awaited<ReturnType<typeof pullSource>> & { sent?: number; deletedShared?: number } = values.pull ? await pullSource(db, source) : await syncSource(db, source);
            console.log(`[sync] ${source.name}: got ${r.imported}, removed ${r.removed}, restored ${r.restored}${r.sent !== undefined ? `, sent ${r.sent}, deleted ${r.deletedShared}` : ""}`);
            for (const f of r.rejected) console.warn(`[sync] skipped (doesn't belong there): ${f}`);
          } catch (err) {
            failed++;
            console.error(`[sync] ${source.name}: ${(err as Error).message}`);
          }
        }
      } finally {
        db.close();
      }
      if (failed) process.exitCode = 1;
      return;
    }

    default:
      console.log(
        [
          "Ethos — usage:",
          "  ethos   (no args)   guided: set up whatever is missing, then pick an open MR/PR to review",
          "  ethos conventions generate|edit [<git address | MR/PR URL>] [--repo <checkout>]   (LLM drafts from the repo; you approve/edit; max 100 lines)",
          "  ethos setup [<git address | MR/PR URL>] [--step forge|llm|conventions|zones|weights]   (re-run setup; every step shows the saved value first)",
          "  ethos review <MR/PR URL> [--pipeline-id N] [--focus \"...\"]   (or <project-id> <mr-iid> on the default host)",
          "  ethos sync-replies <MR/PR URL>   (or <project-id> <mr-iid>)",
          "  ethos backfill <project-id | group/project> [--host h] [--max-mrs 1000] [--with-llm] [--zones]   (--zones: match MRs to the project's zones.yaml, no LLM)",
          "  ethos distill [--author <username>] [--project <project-id>] [--host h]",
          "  ethos panel [--port 4173]   (alias: dashboard; prints a URL with a per-start access token)",
          "  ethos zones generate|edit [<git address | MR/PR URL>] [--repo <checkout>]   (draft zones from the stack's template; edit / skip)",
          "  ethos zones <group/project> [--host h]   (print the project's zone map as Mermaid)",
          "  ethos zones graph <group/project> --repo <checkout> [--host h]   (write zones.graph.json: files red zones import)",
          "  ethos config [show | import-env <path> | set-secret <name> | delete-secret <name>]",
          "  ethos source add <name> <git-url> [--name <your name>]   (connect a team data repo: shared reviews, memory, conventions, zones)",
          "  ethos source share <git address> [--source <name>]   (share one project's data through it; --source needed once you have several)   ·   ethos source ls",
          "  ethos sync [--pull] [--source <name>]   (send your records and get the team's, every repo unless --source; --pull only gets)",
          "",
          `Git host, token and LLM come from ${CONFIG_PATH} + the OS keychain (shell env overrides).`,
        ].join("\n"),
      );
      process.exitCode = command && command !== "help" && command !== "--help" ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(`[ethos] ${(err as Error).message}`);
  process.exitCode = 1;
});
