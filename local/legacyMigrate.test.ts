import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { migrateLegacyState } from "./legacyMigrate.js";
import { DB_PATH, userProjectDir } from "./paths.js";

it("copies the old DB and maps slug files to project dirs via the DB's project paths, once", () => {
  const install = mkdtempSync(join(tmpdir(), "yolont-install-"));
  mkdirSync(join(install, "local", "data"), { recursive: true });
  mkdirSync(join(install, "conventions"));
  const old = new DatabaseSync(join(install, "local", "data", "pr-score.db"));
  old.exec("CREATE TABLE projects (path_with_namespace TEXT); INSERT INTO projects VALUES ('front/app-web');");
  old.close();
  writeFileSync(join(install, "conventions", "front-app-web.md"), "old conventions");

  expect(migrateLegacyState(undefined, install)).toEqual([DB_PATH]); // no host: DB only, retried later
  const copied = migrateLegacyState("https://gl.test", install);
  const target = join(userProjectDir("https://gl.test", "front/app-web"), "conventions.md");
  expect(copied).toEqual([target]);
  expect(readFileSync(target, "utf8")).toBe("old conventions");
  expect(existsSync(install)).toBe(true); // copy, never move
  expect(migrateLegacyState("https://gl.test", install)).toEqual([]);
});
