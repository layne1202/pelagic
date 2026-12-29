import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

function loadMainUpdateHelpers() {
  const mainPath = path.resolve(__dirname, "../../desktop/main.js");
  const src = fs.readFileSync(mainPath, "utf8");
  const start = src.indexOf("function matchesPlatformAssetName");
  const end = src.indexOf("async function fetchLatestPlatformRelease");
  const semverStart = src.indexOf("function parseSemver");
  const semverEnd = src.indexOf("function fetchJson");
  if (start < 0 || end < 0 || semverStart < 0 || semverEnd < 0) {
    throw new Error("Could not locate update matcher functions in desktop/main.js");
  }
  const snippet = `${src.slice(semverStart, semverEnd)}\n${src.slice(start, end)}\n({ matchesPlatformAssetName, pickInstallerAsset, selectPlatformRelease, isNewerVersion })`;
  const ctx = {
    path,
    process: { platform: "darwin", arch: "arm64" },
  };
  return vm.runInNewContext(snippet, ctx) as {
    matchesPlatformAssetName: (name: string, platform?: string, arch?: string) => boolean;
    pickInstallerAsset: (assets: any[], requestedName?: string, platform?: string, arch?: string) => any;
    selectPlatformRelease: (releases: any[], requestedName?: string, platform?: string, arch?: string) => any;
    isNewerVersion: (latest: string, current: string) => boolean;
  };
}

describe("v0.13.6 macOS DMG-gated update check", () => {
  const { selectPlatformRelease, isNewerVersion } = loadMainUpdateHelpers();

  const makeRelease = (tag: string, assetNames: string[], extra: Record<string, any> = {}) => ({
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `https://github.com/layne1202/pelagic/releases/tag/${tag}`,
    body: `Release ${tag}`,
    assets: assetNames.map((name) => ({
      name,
      browser_download_url: `https://github.com/layne1202/pelagic/releases/download/${tag}/${name}`,
      size: 250_000_000,
      digest: "sha256:" + "a".repeat(64),
    })),
    ...extra,
  });

  it("does NOT notify macOS arm64 when latest release only has Windows .exe", () => {
    const releases = [
      makeRelease("v0.13.6", ["Pelagic-Setup-0.13.6-x64.exe"]),
      makeRelease("v0.13.5", ["Pelagic-Setup-0.13.5-x64.exe", "Pelagic-0.13.5-mac-arm64.dmg", "Pelagic-0.13.5-mac-x64.dmg"]),
    ];
    const matched = selectPlatformRelease(releases, "", "darwin", "arm64");
    expect(matched?.release.tag_name).toBe("v0.13.5");
    expect(isNewerVersion(matched.release.tag_name, "0.13.5")).toBe(false);
  });

  it("does NOT notify macOS arm64 when only macOS x64 .dmg is uploaded so far", () => {
    const releases = [
      makeRelease("v0.13.6", ["Pelagic-Setup-0.13.6-x64.exe", "Pelagic-0.13.6-mac-x64.dmg"]),
      makeRelease("v0.13.5", ["Pelagic-0.13.5-mac-arm64.dmg"]),
    ];
    const matchedArm = selectPlatformRelease(releases, "", "darwin", "arm64");
    expect(matchedArm?.release.tag_name).toBe("v0.13.5");
    expect(isNewerVersion(matchedArm.release.tag_name, "0.13.5")).toBe(false);

    const matchedX64 = selectPlatformRelease(releases, "", "darwin", "x64");
    expect(matchedX64?.release.tag_name).toBe("v0.13.6");
    expect(matchedX64?.asset.name).toBe("Pelagic-0.13.6-mac-x64.dmg");
    expect(isNewerVersion(matchedX64.release.tag_name, "0.13.5")).toBe(true);
  });

  it("notifies macOS arm64 as soon as matching arm64 .dmg appears on the release", () => {
    const releases = [
      makeRelease("v0.13.6", ["Pelagic-Setup-0.13.6-x64.exe", "Pelagic-0.13.6-mac-arm64.dmg"]),
    ];
    const matched = selectPlatformRelease(releases, "", "darwin", "arm64");
    expect(matched?.release.tag_name).toBe("v0.13.6");
    expect(matched?.asset.name).toBe("Pelagic-0.13.6-mac-arm64.dmg");
    expect(isNewerVersion(matched.release.tag_name, "0.13.5")).toBe(true);
  });

  it("offers intermediate macOS DMG release when newer than current and latest lacks DMG", () => {
    const releases = [
      makeRelease("v0.13.6", ["Pelagic-Setup-0.13.6-x64.exe"]),
      makeRelease("v0.13.5", ["Pelagic-0.13.5-mac-arm64.dmg"]),
      makeRelease("v0.13.4", ["Pelagic-Setup-0.13.4-x64.exe"]),
    ];
    const matched = selectPlatformRelease(releases, "", "darwin", "arm64");
    expect(matched?.release.tag_name).toBe("v0.13.5");
    expect(isNewerVersion(matched.release.tag_name, "0.13.3")).toBe(true);
  });

  it("skips drafts and prereleases and ignores .zip-only macOS uploads", () => {
    const releases = [
      makeRelease("v0.14.0", ["Pelagic-0.14.0-mac-arm64.dmg"], { prerelease: true }),
      makeRelease("v0.13.7", ["Pelagic-0.13.7-mac-arm64.dmg"], { draft: true }),
      makeRelease("v0.13.6", ["Pelagic-0.13.6-mac-arm64.zip"]),
    ];
    expect(selectPlatformRelease(releases, "", "darwin", "arm64")).toBeNull();
  });

  it("matches Windows x64 .exe cleanly", () => {
    const releases = [
      makeRelease("v0.13.6", ["Pelagic-Setup-0.13.6-x64.exe"]),
    ];
    const matched = selectPlatformRelease(releases, "", "win32", "x64");
    expect(matched?.release.tag_name).toBe("v0.13.6");
    expect(matched?.asset.name).toBe("Pelagic-Setup-0.13.6-x64.exe");
  });
});

describe("v0.13.6 temporary flat projection, About copy, README & daily feedback digest", () => {
  it("does not persist preferredFlatPreset and resets to eqc on startup", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../lib/persistPrefs.ts"), "utf8");
    expect(src).not.toContain("preferredFlatPreset: p.preferredFlatPreset");
    expect(src).not.toContain("state.preferredFlatPreset !== prev.preferredFlatPreset");
    expect(src).toContain('preferredFlatPreset: "eqc"');
  });

  it("uses the exact requested secondary-development intro text in AboutModal", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../components/elements/AboutModal.tsx"), "utf8");
    expect(src).toContain("面向大气海洋与地球科学领域的高性能 NetCDF4 / HDF5 / MAT 与 WebGPU 可视化二次开发的桌面端产品。");
  });

  it("documents .mat support, quick start guide, and Code Signing Policy in README.md", () => {
    const readme = fs.readFileSync(path.resolve(__dirname, "../../README.md"), "utf8");
    expect(readme).toContain(".mat");
    expect(readme).toContain("MATLAB");
    expect(readme).toContain("Quick Start");
    expect(readme).toContain("## Code Signing Policy");
    expect(readme).toContain("SignPath.io");
  });

  it("formats Cloudflare feedback digest as weekly Saturday 12:00 CST report", async () => {
    const workerSrc = fs.readFileSync(path.resolve(__dirname, "../../worker-feedback/src/index.js"), "utf8");
    const workerReadme = fs.readFileSync(path.resolve(__dirname, "../../worker-feedback/README.md"), "utf8");
    expect(workerSrc).toContain("用户反馈周报");
    expect(workerSrc).toContain("每周六 12:00 CST");
    expect(workerSrc).not.toContain("每日 18:00 CST");
    expect(workerReadme).toContain("0 4 * * 6");
  });
});
