import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";

const SAFE_RECORD_ID = /^[A-Za-z0-9._-]{1,100}$/;

export const isSafeRecordId = (id: string): boolean => SAFE_RECORD_ID.test(id) && !id.includes("..");

export const checkRecordSchema = <T extends TSchema>(schema: T, value: unknown): value is Static<T> =>
  Value.Check(schema, value);

export function writeFileAtomic(
  target: string,
  content: string,
  options?: { dirMode?: number; fileMode?: number; chmodMode?: number },
): void {
  mkdirSync(dirname(target), { recursive: true, ...(options?.dirMode !== undefined ? { mode: options.dirMode } : {}) });
  const temp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content, {
      encoding: "utf8",
      ...(options?.fileMode !== undefined ? { mode: options.fileMode } : {}),
    });
    renameSync(temp, target);
    if (options?.chmodMode !== undefined) {
      try { chmodSync(target, options.chmodMode); } catch { /* 权限调整失败不影响内容 */ }
    }
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* 清理失败不影响原始错误 */ }
    throw error;
  }
}

export function writeJsonRecord(target: string, record: unknown): void {
  writeFileAtomic(target, `${JSON.stringify(record, null, 2)}\n`, { dirMode: 0o700, fileMode: 0o600 });
}

export function readJsonRecord<T>(filePath: string, parse: (raw: unknown) => T | null): T | null {
  try {
    return parse(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

export function listJsonRecords<T>(
  dir: string,
  suffix: string,
  read: (id: string) => T | null,
  sortKey: (record: T) => number,
): T[] {
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const records: T[] = [];
  for (const name of names) {
    if (!name.endsWith(suffix)) continue;
    const record = read(name.slice(0, -suffix.length));
    if (record !== null) records.push(record);
  }
  return records.sort((a, b) => sortKey(b) - sortKey(a));
}

export function reconcileStaleRecords<T>(
  records: readonly T[],
  isStale: (record: T) => boolean,
  toStale: (record: T) => T,
  write: (record: T) => void,
): T[] {
  const reconciled: T[] = [];
  for (const record of records) {
    if (!isStale(record)) continue;
    const updated = toStale(record);
    try {
      write(updated);
      reconciled.push(updated);
    } catch {
      // 元数据写入失败不阻断主会话启动。
    }
  }
  return reconciled;
}

export function safeArtifactRelativePath(dir: string, id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  return `${dir}/${safe}.md`;
}

export function writeWorkspaceArtifact(workspaceDir: string, rel: string, content: string): string | null {
  if (workspaceDir === "") return null;
  try {
    writeFileAtomic(join(workspaceDir, rel), content, { fileMode: 0o644, chmodMode: 0o644 });
    return rel;
  } catch {
    return null;
  }
}
