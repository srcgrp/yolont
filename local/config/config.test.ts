import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { applyConfigToEnv, loadConfig, reapplyConfigToEnv, saveConfig, type YolontConfig } from "./config.js";
import { importEnv } from "./importEnv.js";

const empty = (): YolontConfig => loadConfig("/nonexistent/config.yaml");

describe("importEnv", () => {
  it("maps forge + token, keeps LLM precedence order for the default, ignores per-run CI vars", () => {
    const { config, secrets, skipped } = importEnv(
      {
        CI_SERVER_URL: "https://git.example.com/",
        GITLAB_API_TOKEN: "glpat-x",
        CI_PROJECT_ID: "42",
        OPENCODE_ZEN_API_KEY: "zen",
        OPENCODE_ZEN_MODEL: "m1",
        ANTHROPIC_API_KEY: "ant",
        OMNI_API_KEY: "omni-no-url",
        TYPESAFE_API_KEY: "jv",
        JEV_DISABLED: "1",
      },
      empty(),
    );
    expect(config.forges).toEqual([{ host: "git.example.com", type: "gitlab" }]);
    expect(config.defaultLlmProfile).toBe("anthropic");
    expect(config.llmProfiles.map((p) => p.name)).toEqual(["anthropic", "opencode-zen"]);
    expect(secrets).toEqual({ "forge:git.example.com": "glpat-x", "llm:anthropic": "ant", "llm:opencode-zen": "zen", jev: "jv" });
    expect(config.jev).toEqual({ disabled: true });
    expect(skipped[0]).toMatch(/OMNI_API_KEY/);
  });

  it("keeps a sub-path or http GitLab URL, and re-import replaces instead of duplicating", () => {
    const first = importEnv({ CI_SERVER_URL: "http://intranet/gitlab" }, empty()).config;
    const again = importEnv({ CI_SERVER_URL: "http://intranet/gitlab" }, first).config;
    expect(again.forges).toEqual([{ host: "intranet", type: "gitlab", url: "http://intranet/gitlab" }]);
  });
});

describe("applyConfigToEnv", () => {
  const config: YolontConfig = {
    forges: [{ host: "git.example.com", type: "gitlab" }],
    llmProfiles: [{ name: "zen", provider: "openai-compatible", model: "m", baseUrl: "https://gw.test/v1" }],
  };

  it("fills only unset vars, and never adds a second LLM key next to one the shell set", () => {
    const env: NodeJS.ProcessEnv = { CI_SERVER_URL: "https://shell.wins", ANTHROPIC_API_KEY: "shell" };
    applyConfigToEnv(config, env);
    expect(env.CI_SERVER_URL).toBe("https://shell.wins");
    expect(env.OPENCODE_ZEN_API_KEY).toBeUndefined();
    expect(env.OPENCODE_ZEN_MODEL).toBeUndefined();
  });

  it("round-trips through config.yaml", () => {
    const path = `${process.env.YOLONT_CONFIG_DIR}/rt.yaml`;
    saveConfig(config, path);
    expect(readFileSync(path, "utf8")).not.toMatch(/key|token/i);
    expect(loadConfig(path)).toEqual(config);
  });
});

describe("secrets file fallback", () => {
  it("encrypts with YOLONT_PASSPHRASE, refuses without it, and stays 0600", async () => {
    vi.stubEnv("YOLONT_NO_KEYCHAIN", "1");
    vi.stubEnv("YOLONT_PASSPHRASE", "correct horse");
    vi.resetModules();
    const s = await import("./secrets.js");
    s.setSecret("forge:h", "glpat-secret");
    const raw = readFileSync(s.CREDENTIALS_PATH, "utf8");
    expect(raw).not.toContain("glpat-secret");
    expect(s.getSecret("forge:h")).toBe("glpat-secret");
    const { statSync } = await import("node:fs");
    if (process.platform !== "win32") expect(statSync(s.CREDENTIALS_PATH).mode & 0o777).toBe(0o600);

    vi.stubEnv("YOLONT_PASSPHRASE", "wrong");
    expect(() => s.getSecret("forge:h")).toThrow(/wrong YOLONT_PASSPHRASE/);
    (await import("node:fs")).rmSync(s.CREDENTIALS_PATH); // later tests read secrets without a passphrase
    vi.unstubAllEnvs();
  });
});

describe("reapplyConfigToEnv", () => {
  it("replaces only what config filled, never shell-set vars", async () => {
    const env: NodeJS.ProcessEnv = { JEV_MODEL: "from-shell" };
    applyConfigToEnv({ forges: [], llmProfiles: [{ name: "a", provider: "ollama", model: "m1" }], defaultLlmProfile: "a", jev: { model: "cfg" } }, env);
    expect(env.OLLAMA_MODEL).toBe("m1");
    const filled = reapplyConfigToEnv(env); // reloads the (empty) on-disk config
    expect(env.JEV_MODEL).toBe("from-shell");
    expect(env.OLLAMA_MODEL).toBeUndefined();
    expect(filled).not.toContain("JEV_MODEL");
  });
});
