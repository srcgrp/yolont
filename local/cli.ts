import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { applyConfigToEnv, CONFIG_PATH, forgeUrl, loadConfig, saveConfig } from "./config/config.js";
import { importEnv } from "./config/importEnv.js";
import { CREDENTIALS_PATH, deleteSecret, getSecret, maskSecret, secretBackend, setSecret } from "./config/secrets.js";
import { migrateLegacyState } from "./legacyMigrate.js";
import { buildZoneGraph } from "./zones/graph.js";
import { loadZones, renderZonesMermaid } from "../src/zones/zones.js";

// Precedence: shell env > legacy install-dir .env > ~/.config/ethos (config.yaml + secrets).
// ponytail: the install-dir .env is read only until `config import-env` has been run; drop it in Phase 6.
const ROOT_ENV = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");
const usingLegacyEnv = existsSync(ROOT_ENV) && !existsSync(CONFIG_PATH);
if (usingLegacyEnv) process.loadEnvFile(ROOT_ENV);

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} — set it in the shell, or save it once with \`cli.ts config import-env\` / \`config set-secret\`.`);
  return value;
}

/** `ethos config …` — inspect and fill ~/.config/ethos. The setup wizard (Phase 2) builds on this. */
async function runConfigCommand(args: string[]): Promise<void> {
  const [sub, arg] = args;
  const config = loadConfig();
  if (sub === "import-env") {
    const path = arg ?? ROOT_ENV;
    if (!existsSync(path)) throw new Error(`No env file at ${path}`);
    const { config: next, secrets, skipped } = importEnv(parseEnv(readFileSync(path, "utf8")), config);
    for (const [name, value] of Object.entries(secrets)) setSecret(name, value);
    saveConfig(next);
    console.log(`Wrote ${CONFIG_PATH}; ${Object.keys(secrets).length} secret(s) saved to ${secretBackend()}.`);
    for (const s of skipped) console.log(`  skipped: ${s}`);
    if (path === ROOT_ENV) console.log(`The install-dir .env is no longer read now that config.yaml exists — delete it once \`config show\` looks right.`);
    return;
  }
  if (sub === "set-secret" || sub === "delete-secret") {
    if (!arg) throw new Error(`Usage: cli.ts config ${sub} <forge:<host> | llm:<profile> | jev>`);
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
  if (sub && sub !== "show") throw new Error("Usage: cli.ts config [show | import-env [path] | set-secret <name> | delete-secret <name>]");

  console.log(`Config:  ${CONFIG_PATH}${existsSync(CONFIG_PATH) ? "" : " (not created yet)"}`);
  console.log(`Secrets: ${secretBackend()}${secretBackend() === "keychain" ? "" : ` — ${CREDENTIALS_PATH}`}`);
  console.log("\nForges:");
  for (const f of config.forges) console.log(`  ${f.host === config.defaultForge ? "*" : " "} ${f.host}  ${f.type}  ${forgeUrl(f)}  token ${maskSecret(getSecret(`forge:${f.host}`))}`);
  console.log("\nLLM profiles:");
  for (const p of config.llmProfiles)
    console.log(`  ${p.name === config.defaultLlmProfile ? "*" : " "} ${p.name}  ${p.provider}  ${p.model}${p.baseUrl ? `  ${p.baseUrl}` : ""}  key ${p.provider === "ollama" ? "(none needed)" : maskSecret(getSecret(`llm:${p.name}`))}`);
  console.log(`\nJev: key ${maskSecret(getSecret("jev"))}${config.jev?.disabled ? " (disabled)" : ""}`);
  if (usingLegacyEnv) console.log(`\nNote: still reading ${ROOT_ENV}. Run \`cli.ts config import-env\` to move it here.`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "config") return runConfigCommand(rest);
  applyConfigToEnv(loadConfig());
  // ponytail: legacy data has no host, so it's assumed to belong to CI_SERVER_URL; drop with the DB host migration.
  const migrated = migrateLegacyState(process.env.CI_SERVER_URL);
  if (migrated.length > 0) console.error(`[ethos] copied pre-Ethos data to the user dirs:\n${migrated.map((p) => `  ${p}`).join("\n")}`);
  // Must run before any upsertProject: a host-less legacy row never conflicts (NULL), so it'd be duplicated.
  if (process.env.CI_SERVER_URL) {
    const db = openDb();
    const stamped = stampLegacyProjectHost(db, process.env.CI_SERVER_URL);
    db.close();
    if (stamped > 0) console.error(`[ethos] ${stamped} pre-Ethos project(s) assigned to ${process.env.CI_SERVER_URL}.`);
  }

  switch (command) {
    case "backfill": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          "max-mrs": { type: "string", default: "1000" },
          "with-llm": { type: "boolean", default: false },
          zones: { type: "boolean", default: false },
        },
      });
      const projectId = Number(positionals[0]);
      if (!projectId) throw new Error("Usage: cli.ts backfill <project-id> [--max-mrs 1000] [--with-llm] [--zones]");

      await runBackfill({
        projectId,
        gitlabHost: requireEnv("CI_SERVER_URL"),
        gitlabToken: requireEnv("GITLAB_API_TOKEN"),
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
      const projectId = Number(positionals[0]);
      const mrIid = Number(positionals[1]);
      if (!projectId || !mrIid) throw new Error("Usage: cli.ts review <project-id> <mr-iid> [--pipeline-id N] [--focus \"...\"]");

      await runInteractiveReview({
        projectId,
        mrIid,
        gitlabHost: requireEnv("CI_SERVER_URL"),
        gitlabToken: requireEnv("GITLAB_API_TOKEN"),
        gitlabProjectUrl: process.env.CI_PROJECT_URL,
        pipelineId: values["pipeline-id"] ? Number(values["pipeline-id"]) : undefined,
        reviewerFocus: values.focus,
      });
      return;
    }

    case "sync-replies": {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
      const projectId = Number(positionals[0]);
      const mrIid = Number(positionals[1]);
      if (!projectId || !mrIid) throw new Error("Usage: cli.ts sync-replies <project-id> <mr-iid>");

      await runSyncReplies({
        projectId,
        mrIid,
        gitlabHost: requireEnv("CI_SERVER_URL"),
        gitlabToken: requireEnv("GITLAB_API_TOKEN"),
      });
      return;
    }

    case "distill": {
      const { values } = parseArgs({
        args: rest,
        options: {
          author: { type: "string" },
          project: { type: "string" },
        },
      });
      const db = openDb();
      // --project is the GitLab project id (as everywhere on the CLI); memory is keyed by Ethos's own id.
      const projectId = values.project ? findProjectId(db, requireEnv("CI_SERVER_URL"), values.project) : undefined;
      if (values.project && projectId === undefined) throw new Error(`Project ${values.project} isn't in the DB yet — review or backfill it first.`);
      await runDistill(db, { author: values.author, projectId });
      db.close();
      return;
    }

    case "dashboard": {
      const { values } = parseArgs({
        args: rest,
        options: {
          port: { type: "string", default: "4173" },
        },
      });
      const { CI_SERVER_URL: host, GITLAB_API_TOKEN: token } = process.env;
      // Optional: without GitLab creds the dashboard still works, just can't post decisions back.
      await startDashboard({ port: Number(values.port), gitlab: host && token ? { host, token } : undefined });
      return;
    }

    case "zones": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { repo: { type: "string" } } });
      const graphMode = positionals[0] === "graph";
      const projectPath = graphMode ? positionals[1] : positionals[0];
      if (!projectPath || (graphMode && !values.repo)) {
        throw new Error("Usage: cli.ts zones <group/project> | cli.ts zones graph <group/project> --repo <checkout>");
      }
      const files = resolveProjectFiles(requireEnv("CI_SERVER_URL"), projectPath);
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

    default:
      console.log(
        [
          "Ethos — usage (npx tsx cli.ts …):",
          "  cli.ts backfill <project-id> [--max-mrs 1000] [--with-llm] [--zones]   (--zones: match MRs to the project's zones.yaml, no LLM)",
          "  cli.ts review <project-id> <mr-iid> [--pipeline-id N] [--focus \"...\"]",
          "  cli.ts sync-replies <project-id> <mr-iid>",
          "  cli.ts distill [--author <username>] [--project <project-id>]",
          "  cli.ts dashboard [--port 4173]",
          "  cli.ts zones <group/project>   (print the project's zone map as Mermaid)",
          "  cli.ts zones graph <group/project> --repo <checkout>   (write zones.graph.json: files red zones import)",
          "  cli.ts config [show | import-env [path] | set-secret <name> | delete-secret <name>]",
          "",
          `Git host, token and LLM come from ${CONFIG_PATH} + the OS keychain (shell env overrides).`,
        ].join("\n"),
      );
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(`[ethos] ${(err as Error).message}`);
  process.exitCode = 1;
});
