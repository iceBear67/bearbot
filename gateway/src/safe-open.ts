import { closeSync, constants, fstatSync, openSync, readlinkSync, type Stats } from "node:fs";

export type OpenedFile = { fd: number; path: string; stats: Stats };

/**
 * Opens a file in a directory the agent can write (the workspace, DESIGN 15). The gateway runs as bearbot-gw,
 * so a symlink or a renamed directory placed by the agent must not lead it to its own files: a symlink as the
 * last path component fails with ELOOP, a FIFO does not block, and the result carries the path of the opened
 * file from /proc/self/fd. The caller compares `path` with the location it expects and checks
 * `stats.isFile()` before it reads or writes `fd`, and closes `fd`.
 */
export function openNoFollow(path: string, flags: number, mode?: number): OpenedFile {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, mode);
  try {
    return { fd, path: readlinkSync(`/proc/self/fd/${fd}`), stats: fstatSync(fd) };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

export function readNoFollow<T>(path: string, read: (opened: OpenedFile) => T): T {
  const opened = openNoFollow(path, constants.O_RDONLY);
  try {
    return read(opened);
  } finally {
    closeSync(opened.fd);
  }
}

export async function withOpenedNoFollow<T>(
  path: string,
  flags: number,
  mode: number | undefined,
  fn: (opened: OpenedFile) => Promise<T>,
): Promise<T> {
  const opened = openNoFollow(path, flags, mode);
  try {
    return await fn(opened);
  } finally {
    closeSync(opened.fd);
  }
}
