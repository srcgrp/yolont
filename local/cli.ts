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
import { zonesPathFor } from "./conventions/resolve.js";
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

  switch (command) {
    case "backfill": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          "max-mrs": { type: "string", default: "1000" },
          "with-llm": { type: "boolean", default: false },
        },
      });
      const projectId = Number(positionals[0]);
      if (!projectId) throw new Error("Usage: cli.ts backfill <project-id> [--max-mrs 1000] [--with-llm]");

      await runBackfill({
        projectId,
        gitlabHost: requireEnv("CI_SERVER_URL"),
        gitlabToken: requireEnv("GITLAB_API_TOKEN"),
        maxMrs: Number(values["max-mrs"]),
        withLlm: Boolean(values["with-llm"]),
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
      const [projectPath] = rest;
      if (!projectPath) throw new Error("Usage: cli.ts zones <group/project>");
      const path = zonesPathFor(projectPath);
      const zones = loadZones(path);
      if (!zones) throw new Error(`No zones file at ${path}`);
      console.log(renderZonesMermaid(zones));
      return;
    }

    default:
      console.log(
        [
          "pr-score local — usage:",
          "  cli.ts backfill <project-id> [--max-mrs 1000] [--with-llm]",
          "  cli.ts review <project-id> <mr-iid> [--pipeline-id N] [--focus \"...\"]",
          "  cli.ts sync-replies <project-id> <mr-iid>",
          "  cli.ts distill [--author <username>] [--project <project-id>]",
          "  cli.ts dashboard [--port 4173]",
          "  cli.ts zones <group/project>   (print the project's zone map as Mermaid)",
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
