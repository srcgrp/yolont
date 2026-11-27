import { describe, expect, it } from "vitest";
import { loadConfig } from "./config/config.js";
import { setSecret } from "./config/secrets.js";
import { forgeFor } from "./forge.js";

describe("forgeFor token binding", () => {
  const env = { CI_SERVER_URL: "https://git.corp.test", GITLAB_API_TOKEN: "glpat-corp", GITHUB_TOKEN: "ghp-x" };

  it("uses GITLAB_API_TOKEN only for CI_SERVER_URL's own host", () => {
    expect(forgeFor("git.corp.test", undefined, env).type).toBe("gitlab");
    // Another GitLab host must not receive the corp token.
    expect(() => forgeFor("gitlab.other.test", "gitlab", env)).toThrow(/No token for gitlab.other.test/);
  });

  it("uses GITHUB_TOKEN only for github.com, never for a host that merely has a /pull/ URL", () => {
    expect(forgeFor("github.com", "github", env).type).toBe("github");
    expect(() => forgeFor("evil.example", "github", env)).toThrow(/No token for evil.example/);
    expect(loadConfig().forges.find((f) => f.host === "evil.example")).toBeUndefined();
  });

  it("uses a GHE host's own secret and caches the detected type", () => {
    setSecret("forge:ghe.acme.test", "ghe-token");
    expect(forgeFor("ghe.acme.test", "github", env).type).toBe("github");
    expect(loadConfig().forges.find((f) => f.host === "ghe.acme.test")).toEqual({ host: "ghe.acme.test", type: "github" });
    expect(forgeFor("ghe.acme.test", undefined, env).type).toBe("github");
  });

  it("refuses an unknown host without a type hint", () => {
    expect(() => forgeFor("mystery.test", undefined, env)).toThrow(/Unknown git host/);
  });
});
