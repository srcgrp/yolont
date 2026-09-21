import { parseArgs } from "node:util";
import { openDb } from "./db/client.js";
import { runBackfill } from "./mining/backfill.js";
import { runDistill } from "./memory/distill.js";
import { runInteractiveReview } from "./review/interactiveReview.js";
import { startDashboard } from "./backoffice/server.js";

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
      await startDashboard({ port: Number(values.port) });
      return;
    }

    default:
      console.log(
        [
          "pr-score local — usage:",
          "  cli.ts backfill <project-id> [--max-mrs 1000] [--with-llm]",
          "  cli.ts review <project-id> <mr-iid> [--pipeline-id N] [--focus \"...\"]",
          "  cli.ts distill [--author <username>] [--project <project-id>]",
          "  cli.ts dashboard [--port 4173]",
          "",
          "Requires CI_SERVER_URL and GITLAB_API_TOKEN in the environment (e.g. via",
          "`tsx --env-file=../.env cli.ts ...` from inside local/).",
        ].join("\n"),
      );
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(`[pr-score-local] ${(err as Error).message}`);
  process.exitCode = 1;
});
