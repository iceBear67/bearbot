import { TelegramFormatConverter } from "@chat-adapter/telegram";
import { expect, test } from "vitest";
import { OutboundError, SLACK_MARKDOWN_LIMIT, SLACK_TEXT_LIMIT, TELEGRAM_TEXT_LIMIT, splitText } from "../src/outbound.ts";

const converter = new TelegramFormatConverter();
const measure = (s: string) => converter.fromMarkdown(s).length;

test("short text is one part", () => {
  expect(splitText("hello **world**", TELEGRAM_TEXT_LIMIT, measure, true)).toEqual(["hello **world**"]);
});

test("long markdown is cut at line ends and every part fits after MarkdownV2 escaping", () => {
  const lines = Array.from({ length: 900 }, (_, i) => `第 ${i} 行：a.b-c (d) [e] ${"x".repeat(i % 40)}.`);
  const text = lines.join("\n");
  expect(measure(text)).toBeGreaterThan(TELEGRAM_TEXT_LIMIT);
  const parts = splitText(text, TELEGRAM_TEXT_LIMIT, measure, true);
  expect(parts.length).toBeGreaterThan(1);
  for (const p of parts) {
    expect(measure(p)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
  }
  expect(parts.join("\n")).toBe(text);
});

test("a code block cut between parts is closed and reopened", () => {
  const code = Array.from({ length: 400 }, (_, i) => `const v${i} = ${i}; // ${"*".repeat(10)}`).join("\n");
  const text = `前言\n\n\`\`\`ts\n${code}\n\`\`\`\n\n结尾`;
  const parts = splitText(text, TELEGRAM_TEXT_LIMIT, measure, true);
  expect(parts.length).toBeGreaterThan(1);
  for (const p of parts) {
    expect(measure(p)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    const fences = p.split("\n").filter((l) => l.startsWith("```")).length;
    expect(fences % 2).toBe(0);
  }
  expect(parts[1]!.startsWith("```ts\n")).toBe(true);
  expect(parts.at(-1)!.endsWith("结尾")).toBe(true);
});

test("a single line longer than the limit is cut without losing characters", () => {
  const line = "长".repeat(10_000) + "😀".repeat(100);
  const parts = splitText(line, TELEGRAM_TEXT_LIMIT, (s) => s.length, false);
  expect(parts.length).toBe(3);
  for (const p of parts) expect(p.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
  expect(parts.join("")).toBe(line);
});

test("Slack markdown is cut at markdown_text's 12000 characters and plain text at text's 40000", () => {
  const markdown = Array.from({ length: 400 }, (_, i) => `第 ${i} 行：${"あ".repeat(40)}`).join("\n");
  expect(markdown.length).toBeGreaterThan(SLACK_MARKDOWN_LIMIT);
  const markdownParts = splitText(markdown, SLACK_MARKDOWN_LIMIT, (s) => s.length, true);
  expect(markdownParts.length).toBeGreaterThan(1);
  for (const p of markdownParts) expect(p.length).toBeLessThanOrEqual(SLACK_MARKDOWN_LIMIT);
  expect(markdownParts.join("\n")).toBe(markdown);

  expect(splitText(markdown, SLACK_TEXT_LIMIT, (s) => s.length, false)).toEqual([markdown]);
});

test("longer closing fence crossing a split does not leave an empty code block", () => {
  const text = "```\n" + "x".repeat(22) + "\n````\nnext";
  const parts = splitText(text, 30, (s) => s.length, true);
  expect(parts).toEqual(["```\n" + "x".repeat(22) + "\n```", "next"]);

  const text5 = "`````\n" + "x".repeat(20) + "\n``````\nafter";
  const parts5 = splitText(text5, 32, (s) => s.length, true);
  expect(parts5).toEqual(["`````\n" + "x".repeat(20) + "\n`````", "after"]);
});

test("single character exceeding limit throws OutboundError", () => {
  expect(() => splitText("ab", 1, (s) => s.length * 2, false)).toThrow(OutboundError);
  expect(() => splitText("ab", 1, (s) => s.length * 2, false)).toThrow("文本中的单个字符超过平台长度限制");
});

test("over-limit line inside a code fence is split while closing and reopening the fence", () => {
  const text = "```js\n" + "a".repeat(35) + "\n```\nend";
  const parts = splitText(text, 25, (s) => s.length, true);
  expect(parts.length).toBeGreaterThanOrEqual(3);
  for (const p of parts) {
    expect(p.length).toBeLessThanOrEqual(25);
    const fences = p.split("\n").filter((l) => l.startsWith("```")).length;
    expect(fences % 2).toBe(0);
  }
  const codeBody = parts
    .flatMap((p) => p.split("\n"))
    .filter((l) => !l.startsWith("```") && l !== "end")
    .join("");
  expect(codeBody).toBe("a".repeat(35));
  expect(parts.at(-1)!.endsWith("end")).toBe(true);
});

test("tilde ~~~ code fences are closed and reopened across splits including longer closing fences", () => {
  const lines = Array.from({ length: 12 }, (_, i) => `row-${i}-${"v".repeat(10)}`).join("\n");
  const text = `intro\n~~~yaml\n${lines}\n~~~~\noutro`;
  const parts = splitText(text, 80, (s) => s.length, true);
  expect(parts.length).toBeGreaterThan(2);
  for (const p of parts) {
    expect(p.length).toBeLessThanOrEqual(80);
    const tildeLines = p.split("\n").filter((l) => /^~{3,}/.test(l)).length;
    expect(tildeLines % 2).toBe(0);
  }
  expect(parts[1]!.startsWith("~~~yaml\n")).toBe(true);
  expect(parts.at(-1)!.endsWith("outro")).toBe(true);
});
