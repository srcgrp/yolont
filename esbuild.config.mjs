import { build } from "esbuild";

// `node esbuild.config.mjs [ci|cli]` — no argument builds both.
const which = process.argv[2];
const common = { bundle: true, platform: "node", format: "esm", sourcemap: true, minify: false };

// CI job: one self-contained file, so the image never runs `npm install` on a thin runner.
if (!which || which === "ci") {
  await build({
    ...common,
    entryPoints: ["src/index.ts"],
    target: "node22",
    outfile: "dist/index.js",
    banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
  });
}

// `yolont` CLI for the npm package: dependencies stay external (installed by npm). fastify,
// madge (needs typescript at runtime) and the native keyring don't survive bundling.
if (!which || which === "cli") {
  await build({
    ...common,
    entryPoints: ["local/cli.ts"],
    target: "node22",
    outfile: "dist/cli.js",
    packages: "external",
    banner: { js: "#!/usr/bin/env node" },
  });
}
