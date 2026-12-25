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
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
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

describe("loadWorkspaceFile, withImageData, and saveInboxFile", () => {
  test("loadWorkspaceFile rejects directory and FIFO, handles 0-byte file, allows inside symlink and symlinked workspaceDir", async () => {
    const dir = makeTempDir();
    const realWs = join(dir, "real-ws");
    const linkWs = join(dir, "ws-link");
    mkdirSync(realWs);
    symlinkSync(realWs, linkWs);

    const gw = await createInProcessGateway({
      prefix: "/tmp/bblwf",
      name: "load-ws-file",
      config: { workspaceDir: linkWs },
      running: false,
      withChat: false,
    });
    cleanups.push(() => gw.close());

    const subDir = join(realWs, "dir");
    const fifo = join(realWs, "fifo");
    const emptyFile = join(realWs, "empty.txt");
    const realInside = join(realWs, "real.txt");
    const insideLink = join(realWs, "inside-link.txt");

    mkdirSync(subDir);
    execFileSync("mkfifo", [fifo]);
    writeFileSync(emptyFile, "");
    writeFileSync(realInside, "inside-data");
    symlinkSync(realInside, insideLink);

    expect(() => gw.outbound.loadWorkspaceFile("dir")).toThrow(OutboundError);
    expect(() => gw.outbound.loadWorkspaceFile("dir")).toThrow(/不是普通文件/);

    expect(() => gw.outbound.loadWorkspaceFile("fifo")).toThrow(OutboundError);
    expect(() => gw.outbound.loadWorkspaceFile("fifo")).toThrow(/不是普通文件/);

    const empty = gw.outbound.loadWorkspaceFile("empty.txt");
    expect(empty.data.length).toBe(0);
    expect(empty.filename).toBe("empty.txt");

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

  test("saveInboxFile handles 0-byte file and symlinked workspaceDir, rejects symlink/file date subdir, and cleans up .tmp on rename-over-directory", async () => {
    const dir = makeTempDir();
    const realWs = join(dir, "ws");
    const linkWs = join(dir, "ws-link");
    const outside = join(dir, "outside");
    mkdirSync(realWs);
    symlinkSync(realWs, linkWs);
    mkdirSync(outside);

    // 0-byte file via symlinked workspaceDir saves cleanly with no orphan .tmp files
    await saveInboxFile(linkWs, "2026-12-24", "empty.bin", Buffer.alloc(0));
    expect(readFileSync(join(realWs, "inbox", "2026-12-24", "empty.bin")).length).toBe(0);
    expect(readdirSync(join(realWs, "inbox", "2026-12-24"))).toEqual(["empty.bin"]);

    // Date subdir replaced by symlink -> rejected
    symlinkSync(outside, join(realWs, "inbox", "2026-12-25"));
    await expect(saveInboxFile(linkWs, "2026-12-25", "a.txt", Buffer.from("x"))).rejects.toThrow(/不是目录，附件没有保存/);
    expect(readdirSync(outside)).toEqual([]);

    // Date subdir replaced by regular file -> rejected
    writeFileSync(join(realWs, "inbox", "2026-12-26"), "regular-file");
    await expect(saveInboxFile(linkWs, "2026-12-26", "a.txt", Buffer.from("x"))).rejects.toThrow(/不是目录，附件没有保存/);

    // Destination path is an existing directory -> rename fails and .tmp is unlinked (no orphan .tmp files!)
    const targetDir = join(realWs, "inbox", "2026-12-24", "occupied.txt");
    mkdirSync(targetDir);
    await expect(saveInboxFile(linkWs, "2026-12-24", "occupied.txt", Buffer.from("will-fail"))).rejects.toThrow();
    const remaining = readdirSync(join(realWs, "inbox", "2026-12-24"));
    expect(remaining.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(remaining.sort()).toEqual(["empty.bin", "occupied.txt"]);
  });
});
