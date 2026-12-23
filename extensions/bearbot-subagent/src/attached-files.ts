/** 主代理通过 `attachedFiles` 强调的相关文件列表；ACP 后端通过该环境变量按逗号 join 传给外部 agent。 */
export const ATTACHED_FILES_ENV = "BEARBOT_SUBAGENT_ATTACHED_FILES";

/**
 * 规范化派发参数或运行记录里的 attachedFiles。
 * 只接受字符串数组；去掉每项首尾空白，拒绝空项、NUL 与换行，保留原顺序。
 * `undefined` / `null` 返回空数组；类型或内容非法返回 null。
 */
export function normalizeAttachedFiles(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const files: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const file = item.trim();
    if (file === "" || /[\0\r\n]/.test(file)) return null;
    files.push(file);
  }
  return files;
}

/** 把强调文件列表转成提示词片段；空列表不产生任何内容。 */
export function formatAttachedFilesBlock(files: readonly string[]): string[] {
  if (files.length === 0) return [];
  return [
    "<attached-files>",
    ...files.map((file) => `- ${file}`),
    "</attached-files>",
    "",
    "以上是主代理强调的相关文件，请优先阅读并结合任务处理。",
  ];
}
