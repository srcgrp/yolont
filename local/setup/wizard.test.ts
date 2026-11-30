import { expect, test } from "vitest";
import { runningFromNpx } from "./wizard.js";

test("detects a run from the npx cache only", () => {
  expect(runningFromNpx("/home/a/.npm/_npx/3f2a/node_modules/.bin/yolont")).toBe(true);
  expect(runningFromNpx("C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\3f2a\\node_modules\\yolont\\dist\\cli.js")).toBe(true);
  expect(runningFromNpx("/usr/local/lib/node_modules/yolont/dist/cli.js")).toBe(false);
  expect(runningFromNpx("/home/a/code/yolont/local/cli.ts")).toBe(false);
});

test("network errors show their real cause", async () => {
  const { describeFetchError } = await import("./wizard.js");
  const tls = Object.assign(new TypeError("fetch failed"), { cause: { code: "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE" } });
  expect(describeFetchError(tls)).toContain("ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE: the secure connection was refused");
  expect(describeFetchError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }))).toContain("doesn't resolve");
  expect(describeFetchError(new Error("GitHub GET /user → 401: Bad credentials"))).toBe("GitHub GET /user → 401: Bad credentials");
});
