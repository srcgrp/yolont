import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { openDb } from "./db/client.js";
import { runBackfill } from "./mining/backfill.js";
import { runDistill } from "./memory/distill.js";
import { runInteractiveReview } from "./review/interactiveReview.js";
import { runSyncReplies } from "./review/syncReplies.js";
import { startDashboard } from "./backoffice/server.js";
import { writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { resolveProjectFiles } from "./conventions/resolve.js";
import { migrateLegacyState } from "./legacyMigrate.js";
import { buildZoneGraph } from "./zones/graph.js";
import { loadZones, renderZonesMermaid } from "../src/zones/zones.js";

// Load the repo-root .env so every entrypoint (incl. `pnpm dashboard`) sees GitLab/LLM creds
// without needing `--env-file`. Vars already set in the shell take precedence.
const ROOT_ENV = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(ROOT_ENV)) process.loadEnvFile(ROOT_ENV);

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name} (see .env.example at the repo root)`);
  return value;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  // ponytail: legacy data has no host, so it's assumed to belong to CI_SERVER_URL; drop with the DB host migration.
  const migrated = migrateLegacyState(process.env.CI_SERVER_URL);
  if (migrated.length > 0) console.error(`[ethos] copied pre-Ethos data to the user dirs:\n${migrated.map((p) => `  ${p}`).join("\n")}`);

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
      await runDistill(db, { author: values.author, projectId: values.project ? Number(values.project) : undefined });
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
          "pr-score local — usage:",
          "  cli.ts backfill <project-id> [--max-mrs 1000] [--with-llm] [--zones]   (--zones: match MRs to the project's zones.yaml, no LLM)",
          "  cli.ts review <project-id> <mr-iid> [--pipeline-id N] [--focus \"...\"]",
          "  cli.ts sync-replies <project-id> <mr-iid>",
          "  cli.ts distill [--author <username>] [--project <project-id>]",
          "  cli.ts dashboard [--port 4173]",
          "  cli.ts zones <group/project>   (print the project's zone map as Mermaid)",
          "  cli.ts zones graph <group/project> --repo <checkout>   (write zones.graph.json: files red zones import)",
          "",
          "Requires CI_SERVER_URL and GITLAB_API_TOKEN — read from the repo-root .env",
          "automatically (shell env overrides).",
        ].join("\n"),
      );
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(`[pr-score-local] ${(err as Error).message}`);
  process.exitCode = 1;
});
