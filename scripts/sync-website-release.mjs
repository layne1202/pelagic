#!/usr/bin/env node
/**
 * Sync the latest published GitHub Release of layne1202/pelagic into
 * E:\Data\Antigravity_Project\c6si-web\public\pelagic\release.json
 * (and update cache-busting query strings + JSON-LD softwareVersion in index.html).
 *
 * Usage:
 *   node scripts/sync-website-release.mjs                  # sync latest release into c6si-web
 *   node scripts/sync-website-release.mjs --tag v0.14.2    # sync a specific release tag
 *   node scripts/sync-website-release.mjs --push           # also commit & push c6si-web to trigger Cloudflare Pages deploy
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO = "layne1202/pelagic";
const C6SI_WEB_DIR = process.env.C6SI_WEB_DIR || "E:\\Data\\Antigravity_Project\\c6si-web";
const PELAGIC_WEB_DIR = path.join(C6SI_WEB_DIR, "public", "pelagic");
const RELEASE_JSON = path.join(PELAGIC_WEB_DIR, "release.json");
const INDEX_HTML = path.join(PELAGIC_WEB_DIR, "index.html");

const args = process.argv.slice(2);
const tagIdx = args.indexOf("--tag");
const requestedTag = tagIdx >= 0 ? args[tagIdx + 1] : "";
const shouldPush = args.includes("--push");

function fetchReleaseViaGh() {
  const ghArgs = ["release", "view"];
  if (requestedTag) ghArgs.push(requestedTag);
  ghArgs.push("-R", REPO, "--json", "tagName,name,publishedAt,url,body,assets");
  const out = execFileSync("gh", ghArgs, { encoding: "utf8" });
  return JSON.parse(out);
}

function pickAsset(assets, regex) {
  const found = assets.find((a) => regex.test(a.name || ""));
  if (!found) return null;
  const sha = typeof found.digest === "string" ? found.digest.replace(/^sha256:/i, "") : "";
  return {
    name: found.name,
    url: found.url,
    size: Number(found.size) || 0,
    sha256: sha,
  };
}

function extractHighlights(body, fallback) {
  if (typeof body !== "string" || !body.trim()) return fallback;
  const bullets = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .map((l) => l.replace(/^-\s+/, "").replace(/\*\*/g, "").trim());
  const zh = bullets.filter((l) => /[\u4e00-\u9fff]/.test(l)).slice(0, 6);
  const en = bullets.filter((l) => !/[\u4e00-\u9fff]/.test(l)).slice(0, 6);
  return {
    zh: zh.length ? zh : fallback.zh,
    en: en.length ? en : fallback.en,
  };
}

function main() {
  if (!fs.existsSync(RELEASE_JSON)) {
    throw new Error(`Website manifest not found: ${RELEASE_JSON}`);
  }
  const prev = JSON.parse(fs.readFileSync(RELEASE_JSON, "utf8"));
  const rel = fetchReleaseViaGh();
  const tag = rel.tagName;
  const version = tag.replace(/^v/i, "");
  const assets = Array.isArray(rel.assets) ? rel.assets : [];

  const nextManifest = {
    repo: REPO,
    tag,
    version,
    name: rel.name || `Pelagic ${tag}`,
    publishedAt: rel.publishedAt || prev.publishedAt,
    releaseUrl: rel.url || `https://github.com/${REPO}/releases/tag/${tag}`,
    allReleasesUrl: `https://github.com/${REPO}/releases`,
    assets: {
      windows_x64: pickAsset(assets, /Setup-.*-x64\.exe$/i) || prev.assets.windows_x64,
      macos_arm64: pickAsset(assets, /-mac-arm64\.dmg$/i) || prev.assets.macos_arm64,
      macos_x64: pickAsset(assets, /-mac-x64\.dmg$/i) || prev.assets.macos_x64,
    },
    highlights: extractHighlights(rel.body, prev.highlights),
  };

  fs.writeFileSync(RELEASE_JSON, JSON.stringify(nextManifest, null, 2) + "\n", "utf8");
  console.log(`[OK] Updated ${RELEASE_JSON} -> ${tag}`);

  if (fs.existsSync(INDEX_HTML)) {
    let html = fs.readFileSync(INDEX_HTML, "utf8");
    html = html
      .replace(/"softwareVersion":\s*"[^"]+"/g, `"softwareVersion": "${version}"`)
      .replace(/\.\/styles\.css\?v=[^"]+/g, `./styles.css?v=${version}`)
      .replace(/\.\/app\.js\?v=[^"]+/g, `./app.js?v=${version}`)
      .replace(/Pelagic-Setup-[^"]+?-x64\.exe/g, nextManifest.assets.windows_x64.name)
      .replace(/Pelagic-[^"]+?-mac-arm64\.dmg/g, nextManifest.assets.macos_arm64.name)
      .replace(/Pelagic-[^"]+?-mac-x64\.dmg/g, nextManifest.assets.macos_x64.name)
      .replace(/\/releases\/download\/v[^/]+\//g, `/releases/download/${tag}/`)
      .replace(/\/releases\/tag\/v[^"]+/g, `/releases/tag/${tag}`)
      .replace(/id="nav-version-chip">v[^<]+</g, `id="nav-version-chip">${tag}<`)
      .replace(/id="hero-version-tag">v[^<]+</g, `id="hero-version-tag">${tag}<`)
      .replace(/id="dl-version-label">Pelagic v[^<]+</g, `id="dl-version-label">Pelagic ${tag}<`);
    fs.writeFileSync(INDEX_HTML, html, "utf8");
    console.log(`[OK] Synced fallback version & URLs in ${INDEX_HTML}`);
  }

  if (shouldPush) {
    execFileSync("git", ["-C", C6SI_WEB_DIR, "add", "public/pelagic/release.json", "public/pelagic/index.html"], {
      stdio: "inherit",
    });
    const status = execFileSync("git", ["-C", C6SI_WEB_DIR, "status", "--porcelain"], { encoding: "utf8" }).trim();
    if (status) {
      execFileSync("git", ["-C", C6SI_WEB_DIR, "commit", "-m", `chore(pelagic): sync website download links to ${tag}`], {
        stdio: "inherit",
      });
      execFileSync("git", ["-C", C6SI_WEB_DIR, "push", "origin", "main"], { stdio: "inherit" });
      console.log(`[OK] Pushed c6si-web update for ${tag} (Cloudflare Pages auto-deploying)`);
    } else {
      console.log("[INFO] c6si-web already up to date.");
    }
  }
}

main();
