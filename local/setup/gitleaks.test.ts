import { describe, expect, it } from "vitest";
import { gitleaksAsset } from "./gitleaks.js";

describe("gitleaksAsset", () => {
  it("picks the official archive per OS/arch, none for unsupported ones", () => {
    expect(gitleaksAsset("linux", "x64")?.name).toMatch(/^gitleaks_[\d.]+_linux_x64\.tar\.gz$/);
    expect(gitleaksAsset("darwin", "arm64")?.name).toMatch(/_darwin_arm64\.tar\.gz$/);
    expect(gitleaksAsset("win32", "x64")?.name).toMatch(/_windows_x64\.zip$/);
    expect(gitleaksAsset("linux", "ia32")).toBeUndefined();
    expect(gitleaksAsset("linux", "x64")?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
