import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AlertBanner } from "../src/components/AlertBanner";
import { PlatformBadge, StatusBadge } from "../src/components/Badges";
import { ConfirmModal } from "../src/components/ConfirmModal";
import { DiffViewer } from "../src/components/DiffViewer";
import { Gauge } from "../src/components/Gauge";
import { ImageThumbnailList, safeImageDataUrl } from "../src/components/ImageThumbnailList";
import { Pagination } from "../src/components/Pagination";
import { MarkdownContent } from "../src/components/session/MarkdownContent";
import { TonalCard } from "../src/components/TonalCard";

describe("MarkdownContent XSS and link neutralization", () => {
  it("escapes raw HTML tags and strips dangerous link schemes into plain spans", () => {
    const md = [
      `<script>alert("xss")</script>`,
      `<img src="x" onerror="alert(1)">`,
      `[js-link](javascript:alert(1))`,
      `[data-link](data:text/html,<script>alert(1)</script>)`,
      `[vb-link](vbscript:msgbox(1))`,
      `[safe-docs](https://example.com/docs)`,
    ].join("\n\n");

    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: md }));

    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/<[^>]+\sonerror=/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).not.toContain("vbscript:");
    expect(html).not.toContain('href=""');

    // Stripped links render as plain <span> rather than empty <a href="">
    expect(html).toContain("<span>js-link</span>");
    expect(html).toContain("<span>data-link</span>");
    expect(html).toContain("<span>vb-link</span>");

    // Safe https links still render as external anchors
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain(">safe-docs</a>");
  });

  it("renders GFM tables, headings, inline code and fenced code blocks", () => {
    const md = "# 标题\n\n内联 `foo()` 与表格：\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```";
    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: md }));
    expect(html).toContain("<h1");
    expect(html).toContain("<table");
    expect(html).toContain("foo()");
    expect(html).toContain("const x = 1;");
    expect(html).toContain(">ts</span>");
  });
});

describe("ImageThumbnailList and safeImageDataUrl MIME allowlist", () => {
  it("allows only safe raster image MIME types and non-empty base64 payloads", () => {
    for (const mime of ["image/png", "IMAGE/JPEG", " image/gif ", "image/webp", "image/avif"]) {
      expect(safeImageDataUrl(mime, "AAAA")).toBe(`data:${mime.trim().toLowerCase()};base64,AAAA`);
    }
    for (const bad of [
      "image/svg+xml",
      "text/html",
      "text/html;base64,PHNjcmlwdD4=",
      "image/png;charset=utf-8",
      "application/javascript",
      "",
    ]) {
      expect(safeImageDataUrl(bad, "AAAA")).toBeNull();
    }
    expect(safeImageDataUrl("image/png", "")).toBeNull();
    expect(safeImageDataUrl("image/png", "   ")).toBeNull();
  });

  it("renders only allowlisted raster images and omits unsafe SVG/HTML payloads", () => {
    const mixed = renderToStaticMarkup(
      React.createElement(ImageThumbnailList, {
        altPrefix: "附件",
        images: [
          { mimeType: "image/png", data: "iVBORw0KGgo=" },
          { mimeType: "image/svg+xml", data: "PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+" },
          { mimeType: "text/html;base64,PHNjcmlwdD4=", data: "PHNjcmlwdD4=" },
        ],
      }),
    );
    expect(mixed.match(/<img /g)).toHaveLength(1);
    expect(mixed).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(mixed).not.toContain("svg+xml");
    expect(mixed).not.toContain("text/html");

    const allUnsafe = renderToStaticMarkup(
      React.createElement(ImageThumbnailList, {
        altPrefix: "附件",
        images: [
          { mimeType: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=" },
          { mimeType: "text/html", data: "PGh0bWw+" },
        ],
      }),
    );
    expect(allUnsafe).toBe("");
  });
});

describe("pure display components SSR smoke render", () => {
  it("renders Badges, AlertBanner, DiffViewer, Gauge, TonalCard, Pagination and ConfirmModal", () => {
    const badgeHtml = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        React.createElement(StatusBadge, { value: "running" }),
        React.createElement(StatusBadge, { value: "unknown_state" }),
        React.createElement(StatusBadge, { value: "idle", label: "自定义标签" }),
        React.createElement(PlatformBadge, { platform: "telegram" }),
        React.createElement(PlatformBadge, { platform: "qq" }),
        React.createElement(PlatformBadge, { platform: "matrix" }),
      ),
    );
    expect(badgeHtml).toContain("运行中");
    expect(badgeHtml).toContain("unknown_state");
    expect(badgeHtml).toContain("自定义标签");
    expect(badgeHtml).toContain("Telegram");
    expect(badgeHtml).toContain("QQ");
    expect(badgeHtml).toContain("matrix");

    const bannerHtml = renderToStaticMarkup(
      React.createElement(AlertBanner, {
        tone: "success",
        onDismiss: () => {},
        dismissLabel: "关闭提示",
        children: "操作成功",
      }),
    );
    expect(bannerHtml).toContain("操作成功");
    expect(bannerHtml).toContain("关闭提示");

    const emptyDiff = renderToStaticMarkup(React.createElement(DiffViewer, { unified: "" }));
    expect(emptyDiff).toContain("没有文件差异");
    const fullDiff = renderToStaticMarkup(
      React.createElement(DiffViewer, {
        stat: "1 file changed",
        unified: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new",
      }),
    );
    expect(fullDiff).toContain("1 file changed");
    expect(fullDiff).toContain("-old");
    expect(fullDiff).toContain("+new");

    const gaugeHtml = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        React.createElement(Gauge, { label: "CPU", percent: 42, detail: "4 cores", subDetail: "load 0.5" }),
        React.createElement(Gauge, { label: "MEM", percent: 75, detail: "6 GiB" }),
        React.createElement(Gauge, { label: "DISK", percent: 95, detail: "95 GiB" }),
        React.createElement(Gauge, { label: "BAD", percent: Number.NaN, detail: "0" }),
      ),
    );
    expect(gaugeHtml).toContain("42%");
    expect(gaugeHtml).toContain("75%");
    expect(gaugeHtml).toContain("95%");
    expect(gaugeHtml).toContain("0%");
    expect(gaugeHtml).toContain("load 0.5");

    const cardHtml = renderToStaticMarkup(
      React.createElement(TonalCard, { tone: "primary", interactive: true, padding: "sm" }, "卡片内容"),
    );
    expect(cardHtml).toContain("卡片内容");
    expect(cardHtml).toContain("cursor-pointer");

    expect(
      renderToStaticMarkup(
        React.createElement(Pagination, { page: 1, totalPages: 1, total: 5, onPageChange: () => {} }),
      ),
    ).toBe("");
    const pagHtml = renderToStaticMarkup(
      React.createElement(Pagination, { page: 2, totalPages: 4, total: 35, onPageChange: () => {} }),
    );
    expect(pagHtml).toContain("共 35 条");
    expect(pagHtml).toContain("2 / 4");

    const modalHtml = renderToStaticMarkup(
      React.createElement(
        ConfirmModal,
        {
          open: true,
          title: "确认重启",
          description: "重启将中断当前请求",
          danger: true,
          busy: false,
          onConfirm: () => {},
          onCancel: () => {},
        },
        React.createElement("span", null, "附加说明"),
      ),
    );
    expect(modalHtml).toContain("确认重启");
    expect(modalHtml).toContain("重启将中断当前请求");
    expect(modalHtml).toContain("附加说明");
  });
});
