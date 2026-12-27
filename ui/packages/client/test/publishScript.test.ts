import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseReleaseVersion, validatePackageArtifacts } from "../scripts/prepare-publish.mjs";

describe("prepare-publish version and artifact validation", () => {
  it("parses stable and prerelease git tags into npm version and dist-tag", () => {
    expect(parseReleaseVersion("refs/tags/v0.15.0")).toEqual({
      version: "0.15.0",
      distTag: "latest",
      prerelease: false,
    });
    expect(parseReleaseVersion("v1.1.0-nightly")).toEqual({
      version: "1.1.0-nightly",
      distTag: "nightly",
      prerelease: true,
    });
    expect(parseReleaseVersion("v2.0.0-rc.1")).toEqual({
      version: "2.0.0-rc.1",
      distTag: "rc",
      prerelease: true,
    });
    expect(parseReleaseVersion("v1.0.0-0.1")).toEqual({
      version: "1.0.0-0.1",
      distTag: "next",
      prerelease: true,
    });
    expect(parseReleaseVersion("1.2.3-beta.2", "custom-tag")).toEqual({
      version: "1.2.3-beta.2",
      distTag: "custom-tag",
      prerelease: true,
    });
  });

  it("rejects malformed tags and dist-tags immediately", () => {
    for (const bad of ["", "main", "v1.2", "v01.2.3", "v1.2.3/extra", "v1.2.3 beta"]) {
      expect(() => parseReleaseVersion(bad), bad).toThrow();
    }
    expect(() => parseReleaseVersion("v1.2.3", "123-invalid")).toThrow(/Invalid npm dist-tag/);
  });

  it("verifies built package artifacts exist", () => {
    const pkgDir = path.resolve(import.meta.dirname, "..");
    const files = validatePackageArtifacts(pkgDir);
    expect(files).toContain("./dist/index.js");
    expect(files).toContain("./dist/index.d.ts");
    expect(files).toContain("LICENSE.md");
    expect(files).toContain("README.md");
  });
});
