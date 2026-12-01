import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchZones, parseZones, ZonesError } from "../../src/zones/zones.js";
import { ZONE_TEMPLATES_DIR } from "../paths.js";
import { readSetupState } from "../setup/state.js";
import { currentZones, draftZones, keepMatching, loadTemplate, parseGeneratedZones, renderZonesYaml, saveZones, templatesFor, ZONES_EXAMPLE_PATH, zonesPrompt } from "./generate.js";

const ids = (files: string[], stack: string[]) => Object.fromEntries(draftZones(files, stack).zones.map((z) => [z.id, z.level]));

describe("zone templates", () => {
  it("every shipped template validates (globs quoted, ids unique)", () => {
    const names = readdirSync(ZONE_TEMPLATES_DIR).filter((f) => f.endsWith(".yaml"));
    expect(names.sort()).toEqual(["generic.yaml", "nextjs.yaml", "node-api.yaml", "react-spa.yaml"]);
    for (const n of names) expect(loadTemplate(n.replace(".yaml", "")).length).toBeGreaterThan(0);
  });

  it("picks nextjs over react-spa, adds node-api, generic last", () => {
    expect(templatesFor(["node", "react", "nextjs"])).toEqual(["nextjs", "generic"]);
    expect(templatesFor(["react"])).toEqual(["react-spa", "generic"]);
    expect(templatesFor(["nextjs", "node-api"])).toEqual(["nextjs", "node-api", "generic"]);
    expect(templatesFor(["go"])).toEqual(["generic"]);
  });
});

describe("draftZones", () => {
  it("React SPA: only zones (and globs) that match real files", () => {
    const files = ["index.html", "src/main.tsx", "src/App.tsx", "src/providers/Auth.tsx", "src/hooks/useX.ts", "src/pages/Home.tsx", "src/components/Button.tsx", ".github/workflows/ci.yml", "README.md"];
    const d = draftZones(files, ["node", "react"]);
    expect(ids(files, ["node", "react"])).toEqual({
      bootstrap: "red",
      "root-providers": "red",
      "shared-state": "amber",
      "shared-components": "amber",
      routes: "green",
      "build-deploy": "amber",
    });
    expect(d.zones.find((z) => z.id === "bootstrap")!.paths).toEqual(["index.html", "src/main.tsx", "src/App.tsx"]);
    // generic `entrypoints` (src/main.*) is dropped: bootstrap already covers it
    expect(d.zones.some((z) => z.id === "entrypoints")).toBe(false);
    expect(d.matched.bootstrap).toBe(3);
  });

  it("Next.js app", () => {
    const files = ["app/layout.tsx", "app/page.tsx", "app/blog/page.tsx", "app/api/posts/route.ts", "middleware.ts", "next.config.mjs", "components/Nav.tsx"];
    expect(ids(files, ["node", "react", "nextjs"])).toEqual({ "root-layout": "red", middleware: "red", "next-config": "red", "api-routes": "amber", shared: "amber", pages: "green" });
  });

  it("Express API: shared ids (migrations) appear once, stack version wins", () => {
    const files = ["src/server.ts", "src/middleware/auth.ts", "src/routes/users.ts", "src/models/user.ts", "migrations/001_init.sql", "src/jobs/mail.ts", "Dockerfile"];
    const d = draftZones(files, ["node", "express", "node-api"]);
    expect(d.zones.filter((z) => z.id === "migrations")).toHaveLength(1);
    expect(ids(files, ["node", "express", "node-api"])).toEqual({
      startup: "red",
      middleware: "red",
      migrations: "red",
      handlers: "amber",
      "data-access": "amber",
      "background-jobs": "green",
      "build-deploy": "amber",
    });
    expect(() => parseZones(renderZonesYaml(d.zones, d.templates))).not.toThrow();
  });

  it("Go repo: generic only", () => {
    const files = ["cmd/api/main.go", "internal/x.go", "migrations/1.up.sql", "api/v1.proto", "go.mod"];
    expect(ids(files, ["go"])).toEqual({ entrypoints: "red", migrations: "red", "public-api": "amber" });
  });

  it("draft matches exactly what review matching will match", () => {
    const files = ["src/server.ts", "src/routes/a.ts"];
    const d = draftZones(files, ["node-api"]);
    expect(matchZones(d.zones, files).map((h) => h.zone.id).sort()).toEqual(["handlers", "startup"]);
  });
});

describe("saveZones", () => {
  it("round-trips a draft, refuses invalid YAML, and is picked up by resolveProjectFiles", () => {
    const d = draftZones(["src/server.ts"], ["node-api"]);
    const out = saveZones("github.com", "o/z", renderZonesYaml(d.zones, d.templates));
    expect(currentZones("github.com", "o/z")).toMatchObject({ path: out, fromRepo: false });
    expect(() => saveZones("github.com", "o/z2", "zones:\n  - id: Bad Id\n    level: red\n    paths: []\n    why: x\n")).toThrow(ZonesError);
    expect(() => saveZones("github.com", "o/z2", "zones: [")).toThrow(/not valid YAML/);
    expect(currentZones("github.com", "o/z2").path).toBeNull();
  });

  it("an empty zones list is a remembered skip, not a file", () => {
    expect(saveZones("github.com", "o/empty", renderZonesYaml([]))).toBeNull();
    expect(currentZones("github.com", "o/empty").path).toBeNull();
    expect(readSetupState("github.com", "o/empty").zones).toBe("skip");
  });
});

describe("LLM zones", () => {
  it("the shipped format example validates", () => {
    expect(parseZones(readFileSync(ZONES_EXAMPLE_PATH, "utf8")).length).toBeGreaterThan(5);
  });

  it("prompt carries tree, conventions and the example, not file contents", () => {
    const p = zonesPrompt("h/acme/shop", ["react"], "src/\nsrc/pages/", "- Use Redux slices");
    expect(p).toContain("src/pages/");
    expect(p).toContain("Use Redux slices");
    expect(p).toContain("app-bootstrap"); // from the example
    expect(zonesPrompt("p", [], "src/")).not.toContain("<conventions>");
  });

  it("parses the <zones> block (fences tolerated) and prunes globs that match nothing", () => {
    const raw = parseGeneratedZones("blah\n<zones>\n```yaml\nzones:\n  - id: shell\n    level: red\n    paths: ['src/App.tsx', 'src/nope/**']\n    why: x\n  - id: ghost\n    level: green\n    paths: ['ghost/**']\n    why: y\n```\n</zones>");
    const k = keepMatching(parseZones(raw), ["src/App.tsx", "src/pages/Home.tsx"]);
    expect(k.zones.map((z) => [z.id, z.paths])).toEqual([["shell", ["src/App.tsx"]]]);
    expect(k.matched).toEqual({ shell: 1 });
    expect(k.dropped).toEqual(["shell: src/nope/**", "ghost: ghost/**"]);
  });
});
