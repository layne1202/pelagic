import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");

describe("Release compliance, Terms of Use & NSIS license packaging (v0.14.5)", () => {
  it("includes all standard release & compliance documents at repository root", () => {
    const requiredFiles = [
      "LICENSE",
      "TERMS.md",
      "PRIVACY.md",
      "SECURITY.md",
      "THIRD_PARTY_NOTICES.md",
      "CITATION.cff",
      "CHANGELOG.md",
      ".github/ISSUE_TEMPLATE/bug_report.yml",
      ".github/ISSUE_TEMPLATE/feature_request.yml",
      ".github/ISSUE_TEMPLATE/config.yml",
    ];
    for (const rel of requiredFiles) {
      const full = path.join(ROOT, rel);
      expect(fs.existsSync(full), `Missing ${rel}`).toBe(true);
      expect(fs.statSync(full).size, `Empty ${rel}`).toBeGreaterThan(80);
    }
  });

  it("documents bilingual non-commercial research scope, disclaimers, Apache-2.0 compatibility, and Zhenguo Wang interpretation rights in TERMS.md", () => {
    const terms = fs.readFileSync(path.join(ROOT, "TERMS.md"), "utf8");
    expect(terms).toContain("Apache License, Version 2.0");
    expect(terms).toContain("academic research");
    expect(terms).toContain("non-commercial");
    expect(terms).toContain("AS IS");
    expect(terms).toContain("Natural Earth");
    expect(terms).toContain("USD $0");
    expect(terms).toContain("Zhenguo Wang");
    expect(terms).toContain("仅供科研与非商业用途");
    expect(terms).toContain("在适用法律允许的最大范围内");
    expect(terms).toContain("解释权");
    expect(terms).not.toContain("\\$0");
    expect(terms).not.toContain("Layne");
  });

  it("ships UTF-8 BOM + CRLF bilingual license.txt wired into NSIS installer without touching macOS DMG convention", () => {
    const licensePath = path.join(ROOT, "desktop/build/license.txt");
    expect(fs.existsSync(licensePath)).toBe(true);
    const raw = fs.readFileSync(licensePath);
    // UTF-8 BOM (EF BB BF) is required for NSIS 3 Unicode non-localized license files containing CJK text
    expect(raw[0]).toBe(0xef);
    expect(raw[1]).toBe(0xbb);
    expect(raw[2]).toBe(0xbf);
    const text = raw.subarray(3).toString("utf8");
    expect(text).toContain("\r\n");
    expect(text).toContain("Pelagic");
    expect(text).toContain("non-commercial");
    expect(text).toContain("AS IS");
    expect(text).toContain("Zhenguo Wang");
    expect(text).toContain("仅供科研与非商业用途");
    expect(text).toContain("解释权");
    expect(text).toContain("Apache-2.0");
    expect(text).not.toMatch(/\bLayne\b/);
    expect(text).not.toMatch(/Qian/i);

    const desktopPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "desktop/package.json"), "utf8"));
    expect(desktopPkg.build?.nsis?.license).toBe("build/license.txt");
    expect(desktopPkg.build?.dmg?.license).toBeUndefined();
    expect(desktopPkg.version).toBe("0.14.8");
    expect(desktopPkg.author).toBe("Zhenguo Wang");
    expect(desktopPkg.description).toContain("Zhenguo Wang");
    expect(desktopPkg.description).not.toMatch(/Qian/i);

    const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect(rootPkg.version).toBe("0.14.8");
  });

  it("keeps README.md SignPath Code Signing Policy and links all compliance documents", () => {
    const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    expect(readme).toContain("## Code Signing Policy");
    expect(readme).toContain("SignPath.io");
    expect(readme).toContain("TERMS.md");
    expect(readme).toContain("PRIVACY.md");
    expect(readme).toContain("SECURITY.md");
    expect(readme).toContain("THIRD_PARTY_NOTICES.md");
    expect(readme).toContain("CITATION.cff");
    expect(readme).toContain("CHANGELOG.md");
  });

  it("maintains valid CITATION.cff metadata synced to v0.14.8 and attributes Zhenguo Wang (with Qian He as GitHub contributor only)", () => {
    const cff = fs.readFileSync(path.join(ROOT, "CITATION.cff"), "utf8");
    expect(cff).toContain('cff-version: 1.2.0');
    expect(cff).toContain('version: "0.14.8"');
    expect(cff).toContain('family-names: "Wang"');
    expect(cff).toContain('given-names: "Zhenguo"');

    const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    expect(readme).toContain("Zhenguo Wang");
    expect(readme).toMatch(/\*\*Contributors(?:\s*\/\s*贡献者)?\*\*:\s*Qian He/);

    const uiFiles = [
      "src/components/elements/AboutModal.tsx",
      "src/components/elements/AboutInfo.tsx",
      "src/components/elements/BrowZarrPopover.tsx",
    ];
    for (const rel of uiFiles) {
      const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
      expect(content, `${rel} should display Zhenguo Wang`).toContain("Zhenguo Wang");
      expect(content, `${rel} must not contain Qian`).not.toMatch(/Qian/i);
    }
    const footerContent = fs.readFileSync(path.join(ROOT, "src/components/layout/Footer.tsx"), "utf8");
    expect(footerContent).toContain("© 2026 Wang, Z.");
    expect(footerContent).not.toMatch(/Qian/i);
  });
});
