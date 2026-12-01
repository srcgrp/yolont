import { describe, expect, it } from "vitest";
import { installKind, isNewer, ownVersion } from "./version.js";

describe("version", () => {
  it("compares x.y.z numerically", () => {
    expect(isNewer("0.10.0", "0.9.0")).toBe(true);
    expect(isNewer("0.3.0", "0.3.0")).toBe(false);
    expect(isNewer("0.2.9", "0.3.0")).toBe(false);
    expect(isNewer("1.0.0", "0.0.0-stage")).toBe(true);
  });

  it("tells npx, npm and source runs apart", () => {
    expect(installKind("/home/u/.npm/_npx/abc/node_modules/yolont/dist/cli.js")).toBe("npx");
    expect(installKind("/usr/lib/node_modules/yolont/dist/cli.js")).toBe("npm");
    expect(installKind("/usr/bin/yolont")).toBe("npm");
    expect(installKind("/home/u/yolont/local/cli.ts")).toBe("source");
  });

  it("reads the root package's version from a source checkout", () => {
    expect(ownVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
