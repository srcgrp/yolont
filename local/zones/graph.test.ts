import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { matchZones, type Zone } from "../../src/zones/zones.js";
import { buildZoneGraph } from "./graph.js";

const zones: Zone[] = [
  { id: "app-shell", level: "red", paths: ["app/App.tsx"], why: "first paint", watch_for: [] },
  { id: "lazy-pages", level: "green", paths: ["app/pages/**"], why: "lazy", watch_for: [] },
];

function fixtureRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "zones-graph-"));
  const files: Record<string, string> = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", jsx: "react-jsx", moduleSuffixes: [".mobile", ".desktop", ""], paths: { "@helpers/*": ["app/helpers/*"] } } }),
    "app/App.tsx": [
      `import { format } from "@helpers/format";`,
      `import type { Props } from "./types";`,
      `import { Header } from "./Header";`,
      `const Admin = () => import("./pages/Admin");`,
      `export const App = () => format(Header, Admin);`,
    ].join("\n"),
    "app/helpers/format.ts": `import { pad } from "./pad";\nexport const format = (...a: unknown[]) => pad(a);`,
    "app/helpers/pad.ts": `export const pad = (a: unknown) => a;`,
    "app/types.ts": `export type Props = {};`,
    "app/Header.mobile.tsx": `export const Header = 1;`,
    "app/Header.desktop.tsx": `import { icon } from "./icon";\nexport const Header = icon;`,
    "app/icon.ts": `export const icon = 1;`,
    "app/pages/Admin.tsx": `export default 1;`,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  return repo;
}

describe("buildZoneGraph (madge)", () => {
  it("follows aliases and both device variants, skips lazy and type-only imports", async () => {
    const graph = await buildZoneGraph(fixtureRepo(), zones);
    // Header.desktop resolves only through its .mobile sibling (TS picks one suffix), yet its own import still counts.
    expect(graph.reachable).toEqual({
      "app-shell": ["app/Header.desktop.tsx", "app/Header.mobile.tsx", "app/helpers/format.ts", "app/helpers/pad.ts", "app/icon.ts"],
    });

    const hits = matchZones(zones, ["app/helpers/pad.ts", "app/pages/Admin.tsx"], graph);
    expect(hits.map((h) => [h.zone.id, h.files, h.viaImport])).toEqual([
      ["app-shell", ["app/helpers/pad.ts"], ["app/helpers/pad.ts"]],
      ["lazy-pages", ["app/pages/Admin.tsx"], undefined],
    ]);
  }, 30_000);
});
