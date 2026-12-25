import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { ImageThumbnailList, safeImageDataUrl } from "../src/components/ImageThumbnailList";
import { AssistantMessageView } from "../src/components/session/AssistantMessageView";
import { MarkdownContent } from "../src/components/session/MarkdownContent";
import { ToolCallCard } from "../src/components/session/ToolCallCard";
import { UserMessageBubble } from "../src/components/session/UserMessageBubble";
import { DEFAULT_LOCALE, setCurrentLocale } from "../src/i18n";

beforeEach(() => {
  setCurrentLocale(DEFAULT_LOCALE);
});

describe("MarkdownContent XSS and link neutralization", () => {
  it("escapes raw HTML tags and strips dangerous, mixed-case, and entity-encoded link schemes into plain spans", () => {
    const md = [
      `<script>alert("xss")</script>`,
      `<img src="x" onerror="alert(1)">`,
      `[js-link](javascript:alert(1))`,
      `[mixed-js-link](JaVaScRiPt:alert(2))`,
      `[dec-entity-link](&#106;avascript:alert(3))`,
      `[hex-entity-link](&#x6a;avascript:alert(4))`,
      `[data-link](data:text/html,<script>alert(1)</script>)`,
      `[mixed-data-link](DATA:text/html;base64,PHNjcmlwdD4=)`,
      `[vb-link](vbscript:msgbox(1))`,
      `[mixed-vb-link](VbScRiPt:msgbox(2))`,
      `[safe-docs](https://example.com/docs)`,
    ].join("\n\n");

    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: md }));

    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/<[^>]+\sonerror=/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;");
    expect(html).not.toMatch(/href\s*=\s*"[^"]*javascript:/i);
    expect(html).not.toMatch(/href\s*=\s*"[^"]*data:/i);
    expect(html).not.toMatch(/href\s*=\s*"[^"]*vbscript:/i);
    expect(html).not.toContain('href=""');

    // Stripped links render as plain <span> rather than empty <a href="">
    expect(html).toContain("<span>js-link</span>");
    expect(html).toContain("<span>mixed-js-link</span>");
    expect(html).toContain("<span>dec-entity-link</span>");
    expect(html).toContain("<span>hex-entity-link</span>");
    expect(html).toContain("<span>data-link</span>");
    expect(html).toContain("<span>mixed-data-link</span>");
    expect(html).toContain("<span>vb-link</span>");
    expect(html).toContain("<span>mixed-vb-link</span>");

    // Safe https links still render as external anchors
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain(">safe-docs</a>");
  });

  it("handles GFM autolinks safely while keeping dangerous schemes unlinked", () => {
    const md = "Visit https://example.com/autolink and never javascript:alert(1) or www.example.org/docs";
    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: md }));

    expect(html).toContain('href="https://example.com/autolink"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('href="http://www.example.org/docs"');
    expect(html).not.toMatch(/href\s*=\s*"[^"]*javascript:/i);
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

describe("session message views neutralize untrusted payloads", () => {
  it("escapes untrusted HTML and drops unsafe image payloads in UserMessageBubble", () => {
    const html = renderToStaticMarkup(
      React.createElement(UserMessageBubble, {
        item: {
          id: "u-xss",
          kind: "user",
          timestamp: 1_700_000_000_000,
          rawText: `<script>alert("raw")</script>`,
          parsedTurn: {
            role: "member",
            channel: { id: "tg:1", platform: "telegram", name: `<img src=x onerror=alert(1)>` },
            observedLines: [],
            contexts: [],
            messages: [
              {
                id: "m1",
                from: `<script>alert("from")</script>`,
                text: `<img src=x onerror=alert("msg")>`,
                attachments: [{ type: "file", name: `<svg onload=alert(1)>.txt` }],
              },
            ],
          },
          images: [
            { mimeType: "image/svg+xml", data: "PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+" },
            { mimeType: "image/png", data: "iVBORw0KGgo=" },
          ],
        },
      }),
    );

    expect(html).not.toContain("<script");
    expect(html).not.toContain("<svg onload");
    expect(html).not.toMatch(/<[^>]+\sonerror=/i);
    expect(html).not.toContain("svg+xml");
    expect(html).toContain("&lt;script&gt;alert(&quot;from&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(&quot;msg&quot;)&gt;");
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  });

  it("escapes untrusted tool names and argument previews in ToolCallCard", () => {
    const html = renderToStaticMarkup(
      React.createElement(ToolCallCard, {
        nowMs: 2000,
        step: {
          kind: "tool",
          toolCallId: "tc-xss",
          toolName: `<script>alert("tool")</script>`,
          args: { command: `<img src=x onerror=alert("arg")>` },
          resultText: `<script>alert("res")</script>`,
          resultImages: [{ mimeType: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=" }],
          startedAt: 1000,
          durationMs: 250,
          done: true,
        },
      }),
    );

    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/<[^>]+\sonerror=/i);
    expect(html).toContain("&lt;script&gt;alert(&quot;tool&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(&quot;arg&quot;)&gt;");
  });

  it("neutralizes untrusted markdown, tool calls, and error messages in AssistantMessageView", () => {
    const html = renderToStaticMarkup(
      React.createElement(AssistantMessageView, {
        nowMs: 3000,
        item: {
          id: "a-xss",
          kind: "assistant",
          timestamp: 1_700_000_000_000,
          provider: "anthropic",
          model: `<script>alert("model")</script>`,
          stopReason: "error",
          errorMessage: `<img src=x onerror=alert("err")>`,
          steps: [
            { kind: "thinking", text: `<script>alert("think")</script>` },
            {
              kind: "tool",
              toolCallId: "tc-1",
              toolName: "bash",
              argsSummary: `{"command":"<script>alert(1)</script>"}`,
              done: true,
              durationMs: 12,
            },
            {
              kind: "text",
              text: `[click](JaVaScRiPt:alert(1)) and <script>alert("body")</script>`,
            },
          ],
        },
      }),
    );

    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/<[^>]+\sonerror=/i);
    expect(html).not.toMatch(/href\s*=\s*"[^"]*javascript:/i);
    expect(html).toContain("<span>click</span>");
    expect(html).toContain("&lt;script&gt;alert(&quot;body&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(&quot;err&quot;)&gt;");
  });
});
