import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { safeFileName } from "../src/console-adapter.ts";
import { saveInboxFile } from "../src/ingest.ts";
import { OutboundError } from "../src/outbound.ts";
import { openNoFollow, readNoFollow, withOpenedNoFollow } from "../src/safe-open.ts";
import { createInProcessGateway, PNG, putBinding } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makeTempDir(prefix = "/tmp/bbsafe"): string {
  const dir = mkdtempSync(prefix);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("safe-open primitives", () => {
  test("openNoFollow opens regular files, rejects symlinks with ELOOP, opens FIFO with O_NONBLOCK, and detects directories", () => {
    const dir = makeTempDir();
    const realDir = realpathSync(dir);
    const file = join(realDir, "plain.txt");
    const link = join(realDir, "link.txt");
    const fifo = join(realDir, "pipe.fifo");
    const subdir = join(realDir, "sub");
    writeFileSync(file, "hello");
    symlinkSync(file, link);
    execFileSync("mkfifo", [fifo]);
    mkdirSync(subdir);

    // Regular file
    const opened = openNoFollow(file, constants.O_RDONLY);
    try {
      expect(opened.path).toBe(file);
      expect(opened.stats.isFile()).toBe(true);
      expect(readFileSync(opened.fd, "utf8")).toBe("hello");
    } finally {
      closeSync(opened.fd);
    }

    // Symlink -> ELOOP
    expect(() => openNoFollow(link, constants.O_RDONLY)).toThrow(/ELOOP/);

    // FIFO -> opens non-blocking and reports isFIFO() === true, isFile() === false
    const openedFifo = openNoFollow(fifo, constants.O_RDONLY);
    try {
      expect(openedFifo.stats.isFIFO()).toBe(true);
      expect(openedFifo.stats.isFile()).toBe(false);
    } finally {
      closeSync(openedFifo.fd);
    }

    // Directory -> stats.isDirectory() === true, isFile() === false
    const openedDir = openNoFollow(subdir, constants.O_RDONLY);
    try {
      expect(openedDir.stats.isDirectory()).toBe(true);
      expect(openedDir.stats.isFile()).toBe(false);
    } finally {
      closeSync(openedDir.fd);
    }
  });

  test("readNoFollow and withOpenedNoFollow close fd even when the callback throws", async () => {
    const dir = makeTempDir();
    const file = join(dir, "f.txt");
    writeFileSync(file, "abc");

    let capturedSyncFd = -1;
    expect(() =>
      readNoFollow(file, (opened) => {
        capturedSyncFd = opened.fd;
        expect(existsSync(`/proc/self/fd/${capturedSyncFd}`)).toBe(true);
        throw new Error("sync callback error");
      }),
    ).toThrow("sync callback error");
    expect(existsSync(`/proc/self/fd/${capturedSyncFd}`)).toBe(false);

    let capturedAsyncFd = -1;
    await expect(
      withOpenedNoFollow(file, constants.O_RDONLY, undefined, async (opened) => {
        capturedAsyncFd = opened.fd;
        expect(existsSync(`/proc/self/fd/${capturedAsyncFd}`)).toBe(true);
        throw new Error("async callback error");
      }),
    ).rejects.toThrow("async callback error");
    expect(existsSync(`/proc/self/fd/${capturedAsyncFd}`)).toBe(false);
  });
});

describe("safeFileName", () => {
  test("sanitizes path separators, NUL bytes, empty, dot, and dot-dot names", () => {
    expect(safeFileName("report.pdf")).toBe("report.pdf");
    expect(safeFileName("a/b\\c\0d.txt")).toBe("a_b_c_d.txt");
    expect(safeFileName("")).toBe("_");
    expect(safeFileName(".")).toBe("_");
    expect(safeFileName("..")).toBe("_");
    expect(safeFileName("/")).toBe("_");
    expect(safeFileName("中文 文件.png")).toBe("中文 文件.png");
  });
});

describe("loadWorkspaceFile, withImageData, and saveInboxFile", () => {
  test("loadWorkspaceFile rejects directory and FIFO, allows symlink staying inside workspace, and rejects outside symlink", async () => {
    const gw = await createInProcessGateway({
      prefix: "/tmp/bblwf",
      name: "load-ws-file",
      running: false,
      withChat: false,
    });
    cleanups.push(() => gw.close());

    const ws = gw.cfg.workspaceDir;
    const subDir = join(ws, "dir");
    const fifo = join(ws, "fifo");
    const realInside = join(ws, "real.txt");
    const insideLink = join(ws, "inside-link.txt");
    const outsideFile = join(gw.root, "secret.txt");
    const outsideLink = join(ws, "outside-link.txt");

    mkdirSync(subDir);
    execFileSync("mkfifo", [fifo]);
    writeFileSync(realInside, "inside-data");
    symlinkSync(realInside, insideLink);
    writeFileSync(outsideFile, "secret-data");
    symlinkSync(outsideFile, outsideLink);

    expect(() => gw.outbound.loadWorkspaceFile("dir")).toThrow(OutboundError);
    expect(() => gw.outbound.loadWorkspaceFile("dir")).toThrow(/不是普通文件/);

    expect(() => gw.outbound.loadWorkspaceFile("fifo")).toThrow(OutboundError);
    expect(() => gw.outbound.loadWorkspaceFile("fifo")).toThrow(/不是普通文件/);

    expect(() => gw.outbound.loadWorkspaceFile("outside-link.txt")).toThrow(/文件不在工作区目录内/);

    const loaded = gw.outbound.loadWorkspaceFile("inside-link.txt");
    expect(loaded.data.toString("utf8")).toBe("inside-data");
    expect(loaded.filename).toBe("inside-link.txt");
    expect(loaded.mimeType).toBe("text/plain");

    const renamed = gw.outbound.loadWorkspaceFile("inside-link.txt", "custom.json");
    expect(renamed.filename).toBe("custom.json");
    expect(renamed.mimeType).toBe("application/json");
  });

  test("withImageData rejects directory replacement and path mismatch via BridgeServer", async () => {
    const gw = await createInProcessGateway({
      prefix: "/tmp/bbimg",
      name: "with-image-data",
      config: { platforms: { telegram: { botToken: "123:x" } }, imageMaxBytes: 1024 },
      withChat: false,
      listenBridge: true,
    });
    cleanups.push(() => gw.close());

    putBinding(gw.repo, "telegram:1");
    const date = "2026-12-24";
    const dirImgRel = `inbox/${date}/dir-replaced.png`;
    const symlinkDirRel = `inbox/linked-dir/a.png`;

    mkdirSync(join(gw.cfg.workspaceDir, dirImgRel), { recursive: true });
    const otherDir = join(gw.cfg.workspaceDir, "real-other");
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, "a.png"), PNG);
    symlinkSync(otherDir, join(gw.cfg.workspaceDir, "inbox", "linked-dir"));

    const insertImg = (id: string, text: string, relPath: string) =>
      gw.log.insertInbound({
        kind: "message",
        threadId: "telegram:1",
        channelId: "telegram:1",
        messageId: id,
        payload: {
          kind: "message",
          id,
          platform: "telegram",
          channel: { id: "telegram:1", isDM: true },
          thread: "telegram:1",
          sender: { id: "telegram:1", name: "Alice", role: "member", isBot: false },
          time: "2026-12-24T12:00:00+08:00",
          text,
          mentionsBot: false,
          edited: false,
          attachments: [{ type: "image", name: "p.png", path: relPath, size: PNG.length, mimeType: "image/png" }],
          trigger: true,
        },
        createdAt: Date.now(),
        quoteId: null,
      });

    insertImg("m1", "dir-img", dirImgRel);
    insertImg("m2", "path-mismatch-img", symlinkDirRel);
    gw.bridge.pump();

    const m1 = await gw.peer!.waitMessage((m) => m.text === "dir-img");
    expect(m1.attachments[0].data).toBeUndefined();
    expect(m1.attachments[0].error).toBe("文件已被替换，没有读取");

    const m2 = await gw.peer!.waitMessage((m) => m.text === "path-mismatch-img");
    expect(m2.attachments[0].data).toBeUndefined();
    expect(m2.attachments[0].error).toBe("文件已被替换，没有读取");
  });

  test("saveInboxFile rejects symlink/file date subdir and cleans up .tmp on write or rename failure", async () => {
    const dir = makeTempDir();
    const ws = join(dir, "ws");
    const outside = join(dir, "outside");
    mkdirSync(ws);
    mkdirSync(outside);

    // Normal save succeeds and leaves no .tmp files
    await saveInboxFile(ws, "2026-12-24", "ok.txt", Buffer.from("content"));
    expect(readFileSync(join(ws, "inbox", "2026-12-24", "ok.txt"), "utf8")).toBe("content");
    expect(readdirSync(join(ws, "inbox", "2026-12-24"))).toEqual(["ok.txt"]);

    // Date subdir replaced by symlink -> rejected
    symlinkSync(outside, join(ws, "inbox", "2026-12-25"));
    await expect(saveInboxFile(ws, "2026-12-25", "a.txt", Buffer.from("x"))).rejects.toThrow(/不是目录，附件没有保存/);
    expect(readdirSync(outside)).toEqual([]);

    // Date subdir replaced by regular file -> rejected
    writeFileSync(join(ws, "inbox", "2026-12-26"), "regular-file");
    await expect(saveInboxFile(ws, "2026-12-26", "a.txt", Buffer.from("x"))).rejects.toThrow(/不是目录，附件没有保存/);

    // Destination path is an existing directory -> rename fails and .tmp is unlinked (no orphan .tmp files!)
    const targetDir = join(ws, "inbox", "2026-12-24", "occupied.txt");
    mkdirSync(targetDir);
    await expect(saveInboxFile(ws, "2026-12-24", "occupied.txt", Buffer.from("will-fail"))).rejects.toThrow();
    const remaining = readdirSync(join(ws, "inbox", "2026-12-24"));
    expect(remaining.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(remaining.sort()).toEqual(["occupied.txt", "ok.txt"]);

    // Existing symlink at final destination is atomically replaced without writing through symlink
    const victim = join(outside, "victim.txt");
    writeFileSync(victim, "untouched");
    const linkDest = join(ws, "inbox", "2026-12-24", "replace-me.txt");
    symlinkSync(victim, linkDest);
    await saveInboxFile(ws, "2026-12-24", "replace-me.txt", Buffer.from("safe-data"));
    expect(readFileSync(victim, "utf8")).toBe("untouched");
    expect(readFileSync(linkDest, "utf8")).toBe("safe-data");
    unlinkSync(linkDest);
  });
});
