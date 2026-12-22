import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LucideIcon } from "lucide-react";

const iconCache = new Map<string, string>();

/**
 * 将 lucide-react 图标组件序列化为 SVG 字符串，供 material 组件的 icon 属性使用。
 */
export function iconHtml(Icon: LucideIcon, size = 20, strokeWidth = 1.9): string {
  const name = Icon.displayName || Icon.name || "icon";
  const key = `${name}:${size}:${strokeWidth}`;
  const cached = iconCache.get(key);
  if (cached) return cached;
  const html = renderToStaticMarkup(
    React.createElement(Icon, {
      size,
      strokeWidth,
      style: { fill: "none" },
      "aria-hidden": true,
    }),
  );
  iconCache.set(key, html);
  return html;
}
