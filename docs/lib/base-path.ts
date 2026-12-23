export const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
export const isExport = process.env.NEXT_PUBLIC_DOCS_EXPORT === '1';

export function withBasePath(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) return path;
  return `${basePath}${path}`;
}
