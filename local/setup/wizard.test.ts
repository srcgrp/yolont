import { expect, test } from "vitest";
import { runningFromNpx } from "./wizard.js";

test("detects a run from the npx cache only", () => {
  expect(runningFromNpx("/home/a/.npm/_npx/3f2a/node_modules/.bin/yolont")).toBe(true);
  expect(runningFromNpx("C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\3f2a\\node_modules\\yolont\\dist\\cli.js")).toBe(true);
  expect(runningFromNpx("/usr/local/lib/node_modules/yolont/dist/cli.js")).toBe(false);
  expect(runningFromNpx("/home/a/code/yolont/local/cli.ts")).toBe(false);
});
