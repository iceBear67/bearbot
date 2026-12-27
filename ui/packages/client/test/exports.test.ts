import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as rootApi from "@bearbot/ui-client";
import * as httpApi from "@bearbot/ui-client/http";
import * as wsApi from "@bearbot/ui-client/ws";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const PKG_JSON = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8")) as {
  name: string;
  exports: Record<string, string | { import?: string; types?: string }>;
};

describe("@bearbot/ui-client public export surface", () => {
  it("exposes expected runtime symbols on root, ./http, and ./ws entrypoints", () => {
    expect(Object.keys(rootApi).sort()).toEqual([
      "ApiError",
      "WSManager",
      "createBearbotClient",
      "createWSManager",
      "isUnauthenticatedAuthPath",
      "wsTopics",
    ]);
    expect(Object.keys(httpApi).sort()).toEqual([
      "ApiError",
      "createBearbotClient",
      "isUnauthenticatedAuthPath",
    ]);
    expect(Object.keys(wsApi).sort()).toEqual([
      "WSManager",
      "createWSManager",
      "wsTopics",
    ]);
    expect(rootApi.wsTopics.logs("gateway")).toBe("logs:gateway");
    expect(rootApi.wsTopics.subagent("sa-1")).toBe("subagent:sa-1");
    expect(rootApi.wsTopics.workflow("wf-1")).toBe("workflow:wf-1");
    expect(rootApi.wsTopics.recovery("inc-1")).toBe("recovery:inc-1");
  });

  it("emits every declared export artifact (.js and .d.ts) in dist/", () => {
    for (const [subpath, target] of Object.entries(PKG_JSON.exports)) {
      if (typeof target === "string") {
        expect(fs.existsSync(path.resolve(PKG_DIR, target)), subpath).toBe(true);
        continue;
      }
      if (target.import) {
        const jsPath = path.resolve(PKG_DIR, target.import);
        expect(fs.existsSync(jsPath), `${subpath}:import`).toBe(true);
      }
      if (target.types) {
        const dtsPath = path.resolve(PKG_DIR, target.types);
        expect(fs.existsSync(dtsPath), `${subpath}:types`).toBe(true);
        expect(fs.statSync(dtsPath).size, `${subpath}:types non-empty`).toBeGreaterThan(0);
      }
    }
  });

  it("rejects unexported internal subpaths at runtime", async () => {
    const internalPath = "@bearbot/ui-client/dist/http.js";
    await expect(import(internalPath)).rejects.toThrow(/not exported|Package subpath/);
  });
});
