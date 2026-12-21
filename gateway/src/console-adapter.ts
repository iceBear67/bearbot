import { createReadStream, createWriteStream, fstatSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import * as readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import * as tty from "node:tty";
import type { Readable, Writable } from "node:stream";
import {
  Message,
  NotImplementedError,
  convertEmojiPlaceholders,
  defaultEmojiResolver,
  parseMarkdown,
  stringifyMarkdown,
  type Adapter,
  type AdapterPostableMessage,
  type Attachment,
  type Author,
  type CardElement,
  type ChatInstance,
  type EmojiValue,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  type RawMessage,
  type ThreadInfo,
  type WebhookOptions,
} from "chat";
import { extractCard, extractFiles, extractPostableAttachments, toBuffer, type PlatformName } from "@chat-adapter/shared";
import mime from "mime";
import { errorText, type PinoLogger } from "./log.ts";
import { attachmentTypeOf } from "./outbound.ts";
import { StatusRecorder } from "./platform-status.ts";
import { CONSOLE_CHANNEL } from "./repo.ts";
import { clock, localDate } from "./time.ts";

export type ConsoleRaw = { id: string; text: string; time: number; file?: { path: string; name: string; size: number; mimeType?: string } };
export type ConsoleAdapterOptions = {
  inputFd: number;
  outputFd: number;
  filesDir: string;
  workspaceDir: string;
  userName: string;
  logger: PinoLogger;
};

const OPERATOR: Author = { userId: "operator", userName: "operator", fullName: "控制台", isBot: false, isMe: false };
const PROMPT = "> ";
const CONTINUATION_PROMPT = "... ";
const TYPING_PREFIX = "(处理中) ";
const TYPING_RESET_MS = 10_000;
const DETACH_HINT = "docker attach 中按 Ctrl-P Ctrl-Q 断开；停止 bearbot 请执行 docker stop";
const SHARED: { platform: PlatformName } = { platform: "console" as unknown as PlatformName };

const HELP = [
  "本地命令：",
  "  :help                 显示本说明",
  "  :file <路径> [文字]   发送一个文件，文字作为这条消息的正文；路径为绝对路径或相对工作区目录的路径",
  "  ::<文字>              发送以 : 开头的普通消息",
  "其他输入：",
  "  以 / 开头的输入作为命令发送，/bb help 查看管理命令",
  "  行尾为 \\ 时继续输入下一行，合并为一条消息",
  `  Ctrl-C 清除正在输入的内容；${DETACH_HINT}`,
].join("\n");

export function safeFileName(name: string): string {
  const cleaned = name.replace(/[/\\\0]/g, "_");
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "_" : cleaned;
}

const seqPart = (messageId: string): string => /^\d+-(\d+)$/.exec(messageId)?.[1] ?? messageId;

const isStreamFd = (fd: number): boolean => {
  const st = fstatSync(fd);
  return st.isFIFO() || st.isSocket();
};

export class ConsoleAdapter implements Adapter<Record<string, never>, ConsoleRaw> {
  readonly name = "console";
  readonly userName: string;
  readonly persistThreadHistory = true;
  readonly status: StatusRecorder;
  readonly interactive: boolean;

  private chat: ChatInstance | null = null;
  private readonly idBase = Date.now();
  private counter = 0;
  private input: Readable | null = null;
  private output: Writable | null = null;
  private rl: readline.Interface | null = null;
  private history: string[] = [];
  private pasting = false;
  private pasteLines: string[] = [];
  private continuation: string[] = [];
  private typing = false;
  private typingTimer: NodeJS.Timeout | null = null;
  private inputStopped = false;
  private outputError: Error | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: ConsoleAdapterOptions) {
    this.userName = options.userName;
    this.interactive = tty.isatty(options.inputFd);
    this.status = new StatusRecorder("console", this.interactive ? "interactive" : "line");
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    const { inputFd, outputFd } = this.options;
    const input: Readable = this.interactive
      ? new tty.ReadStream(inputFd)
      : isStreamFd(inputFd) ? new Socket({ fd: inputFd, readable: true, writable: false }) : createReadStream("", { fd: inputFd });
    const output: Writable = this.interactive
      ? new tty.WriteStream(outputFd)
      : isStreamFd(outputFd) ? new Socket({ fd: outputFd, readable: false, writable: true }) : createWriteStream("", { fd: outputFd });
    this.input = input;
    this.output = output;
    output.on("error", (e) => {
      this.status.recordError(e);
      if (this.outputError === null) {
        this.outputError = e;
        this.options.logger.error({ err: e }, "console output failed, sending to the console fails from now on");
      }
    });
    if (this.interactive) {
      input.on("end", () => this.inputEnded());
      input.on("error", (e) => {
        if (this.rl === null) this.inputFailed(e);
      });
      input.on("keypress", (_s: string | undefined, key: readline.Key | undefined) => {
        if (key?.name === "paste-start") this.pasting = true;
        else if (key?.name === "paste-end") this.pasting = false;
      });
      this.rl = this.createInterface();
      this.printStatus("控制台已连接");
    } else {
      this.printStatus("控制台已连接");
      this.readLines(input);
    }
  }

  async disconnect(): Promise<void> {
    this.stopInput();
  }

  stopInput(): void {
    if (this.inputStopped) return;
    this.inputStopped = true;
    if (this.rl) {
      const rl = this.rl;
      this.rl = null;
      this.clearEditArea(rl, this.output!);
      rl.close();
      this.output!.write("\x1b[?2004l");
    }
    this.input?.destroy();
  }

  private createInterface(): readline.Interface {
    const rl = readline.createInterface({
      input: this.input!,
      output: this.output!,
      terminal: true,
      prompt: PROMPT,
      history: this.history,
    });
    rl.on("history", (history: string[]) => (this.history = history));
    rl.setPrompt(this.promptText());
    rl.on("line", (line) => this.onInteractiveLine(line));
    rl.on("SIGINT", () => {
      this.continuation = [];
      this.pasteLines = [];
      this.pasting = false;
      rl.write(null, { ctrl: true, name: "e" });
      rl.write(null, { ctrl: true, name: "u" });
      rl.setPrompt(this.promptText());
      this.enableBracketedPaste();
      this.printLine(DETACH_HINT);
    });
    rl.on("SIGTSTP", () => this.printLine(DETACH_HINT));
    rl.on("error", (e) => this.inputFailed(e));
    rl.on("close", () => {
      if (this.rl !== rl) return;
      this.rl = null;
      if (this.inputStopped || this.input!.readableEnded || this.input!.destroyed) return;
      this.continuation = [];
      this.pasteLines = [];
      this.rl = this.createInterface();
      this.printLine(DETACH_HINT);
    });
    this.enableBracketedPaste();
    rl.prompt();
    return rl;
  }

  private enableBracketedPaste(): void {
    if (this.outputError === null) this.output!.write("\x1b[?2004h");
  }

  private onInteractiveLine(line: string): void {
    if (this.inputStopped) return;
    if (this.pasting) {
      this.pasteLines.push(line);
      return;
    }
    if (this.pasteLines.length > 0) {
      const merged = line === "" ? this.pasteLines.join("\n") : [...this.pasteLines, line].join("\n");
      this.pasteLines = [];
      this.acceptLine(merged);
    } else {
      this.acceptLine(line);
    }
    if (this.rl) {
      this.rl.setPrompt(this.promptText());
      this.enableBracketedPaste();
      this.rl.prompt();
    }
  }

  private readLines(input: Readable): void {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    input.on("data", (chunk: Buffer) => {
      if (this.inputStopped) return;
      buffer += decoder.write(chunk);
      for (let nl: number; (nl = buffer.indexOf("\n")) >= 0; ) {
        const raw = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        this.acceptLine(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
      }
    });
    input.on("end", () => {
      buffer += decoder.end();
      if (buffer !== "" && !this.inputStopped) this.acceptLine(buffer);
      buffer = "";
      if (this.continuation.length > 0) {
        const text = this.continuation.join("\n");
        this.continuation = [];
        this.submit(text);
      }
      this.inputEnded();
    });
    input.on("error", (e) => this.inputFailed(e));
  }

  private inputEnded(): void {
    this.status.set("input-ended");
    this.options.logger.info("console input ended");
  }

  private inputFailed(e: Error): void {
    this.options.logger.error({ err: e }, "console input failed");
    this.status.recordError(e);
    this.status.set("input-ended");
  }

  private acceptLine(line: string): void {
    if (line.endsWith("\\")) {
      this.continuation.push(line.slice(0, -1));
      return;
    }
    const text = [...this.continuation, line].join("\n");
    this.continuation = [];
    this.submit(text);
  }

  private submit(text: string): void {
    if (text.trim() !== "") this.queue = this.queue.then(() => this.process(text));
  }

  private async process(text: string): Promise<void> {
    if (text.startsWith("::")) return this.sendMessage(text.slice(1));
    if (text.startsWith(":")) return this.localCommand(text);
    const trimmed = text.trimStart();
    const slash = /^(\/\S*)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (slash && slash[1] !== "/") {
      const raw: ConsoleRaw = { id: this.nextId(), text: trimmed, time: Date.now() };
      return this.dispatch(() =>
        this.chat!.processSlashCommand(
          { adapter: this, channelId: CONSOLE_CHANNEL, command: slash[1]!, text: slash[2] ?? "", user: OPERATOR, raw },
          undefined,
        ),
      );
    }
    await this.sendMessage(text);
  }

  private async localCommand(text: string): Promise<void> {
    const head = /^(:\S*)/.exec(text)![1]!;
    if (head === ":help" && text.trim() === ":help") {
      this.printLine(HELP);
      return;
    }
    if (head !== ":file") {
      this.printError(`未知的本地命令：${head}，输入 :help 查看说明`);
      return;
    }
    const m = /^:file\s+(?:"([^"]*)"|'([^']*)'|(\S+))(?:\s+([\s\S]*))?$/.exec(text);
    const given = m ? (m[1] ?? m[2] ?? m[3])! : "";
    if (!m || given === "") {
      this.printError("用法：:file <路径> [文字]");
      return;
    }
    const path = isAbsolute(given) ? given : resolve(this.options.workspaceDir, given);
    let size: number;
    try {
      const st = statSync(path);
      if (!st.isFile()) {
        this.printError(`不是普通文件：${path}`);
        return;
      }
      size = st.size;
    } catch (e) {
      this.printError(`无法读取文件 ${path}：${errorText(e)}`);
      return;
    }
    const name = path.slice(path.lastIndexOf("/") + 1);
    await this.sendMessage(m[4] ?? "", { path, name, size, mimeType: mime.getType(name) ?? undefined });
  }

  private nextId(): string {
    return `${this.idBase}-${++this.counter}`;
  }

  private async sendMessage(text: string, file?: ConsoleRaw["file"]): Promise<void> {
    const raw: ConsoleRaw = { id: this.nextId(), text, time: Date.now(), file };
    await this.dispatch(() => this.chat!.processMessage(this, CONSOLE_CHANNEL, this.parseMessage(raw)));
  }

  private async dispatch(run: () => Promise<void> | void): Promise<void> {
    try {
      await run();
    } catch (e) {
      this.printError(`消息处理失败：${errorText(e)}`);
    }
  }

  private promptText(): string {
    return (this.typing ? TYPING_PREFIX : "") + (this.continuation.length > 0 ? CONTINUATION_PROMPT : PROMPT);
  }

  private clearEditArea(rl: readline.Interface, out: Writable): void {
    readline.moveCursor(out, 0, -rl.getCursorPos().rows);
    readline.cursorTo(out, 0);
    readline.clearScreenDown(out);
  }

  private redrawPrompt(rl: readline.Interface): void {
    (rl as readline.Interface & { prevRows: number }).prevRows = 0;
    rl.setPrompt(this.promptText());
    rl.prompt(true);
  }

  private writeBlock(out: Writable, text: string, done?: (e: Error | null | undefined) => void): void {
    if (this.rl) this.clearEditArea(this.rl, out);
    out.write(text.endsWith("\n") ? text : `${text}\n`, done);
    if (this.rl) this.redrawPrompt(this.rl);
  }

  printLine(text: string): void {
    if (this.outputError === null && this.output) this.writeBlock(this.output, text);
  }

  private async sendBlock(text: string): Promise<void> {
    if (!this.output) throw new Error("the console adapter is not initialized");
    if (this.outputError !== null) throw new Error(`控制台输出已失败：${errorText(this.outputError)}`);
    const out = this.output;
    await new Promise<void>((resolve, reject) => this.writeBlock(out, text, (e) => (e ? reject(e) : resolve())));
  }

  printStatus(text: string): void {
    this.printLine(`[${clock(new Date())} 状态] ${text}`);
  }

  printError(text: string): void {
    this.printLine(`[${clock(new Date())} 错误] ${text}`);
  }

  private setTyping(on: boolean): void {
    if (this.typingTimer) {
      clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
    if (on) {
      this.typingTimer = setTimeout(() => this.setTyping(false), TYPING_RESET_MS);
      this.typingTimer.unref();
    }
    if (this.typing === on) return;
    this.typing = on;
    if (this.rl && this.outputError === null) {
      this.clearEditArea(this.rl, this.output!);
      this.redrawPrompt(this.rl);
    }
  }

  private body(message: AdapterPostableMessage): string[] {
    const lines: string[] = [];
    const card = extractCard(message);
    const text =
      typeof message === "string"
        ? message
        : "raw" in message
          ? message.raw
          : "markdown" in message
            ? message.markdown
            : "ast" in message
              ? stringifyMarkdown(message.ast)
              : "card" in message && message.fallbackText
                ? message.fallbackText
                : null;
    if (text) lines.push(convertEmojiPlaceholders(text, "gchat"));
    if (card) lines.push(JSON.stringify(card as CardElement, null, 2).replace(/^/gm, "  "));
    return lines;
  }

  private async saveFiles(id: string, message: AdapterPostableMessage): Promise<string[]> {
    const items: { name: string; data: Buffer | null; mimeType?: string; url?: string }[] = [];
    for (const f of extractFiles(message)) {
      items.push({ name: f.filename, data: await toBuffer(f.data, SHARED), mimeType: f.mimeType });
    }
    for (const a of extractPostableAttachments(message)) {
      const data = a.data ? await toBuffer(a.data, SHARED) : a.fetchData ? await toBuffer(await a.fetchData(), SHARED) : null;
      items.push({ name: a.name ?? a.type, data, mimeType: a.mimeType, url: a.url });
    }
    if (items.length === 0) return [];
    const dir = join(this.options.filesDir, localDate(new Date()));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const usedNames = new Set<string>();
    const lines: string[] = [];
    for (const [i, item] of items.entries()) {
      const mimeType = item.mimeType ?? mime.getType(item.name) ?? "未知类型";
      if (!item.data) {
        lines.push(`  [文件] ${item.name}，${mimeType} → ${item.url ?? "没有内容"}`);
        continue;
      }
      const base = safeFileName(item.name);
      let fileName = `${id}-${base}`;
      if (usedNames.has(fileName)) {
        let seq = i + 1;
        while (usedNames.has(`${id}-${seq}-${base}`)) seq += 1;
        fileName = `${id}-${seq}-${base}`;
      }
      usedNames.add(fileName);
      const path = join(dir, fileName);
      await writeFile(path, item.data, { mode: 0o600 });
      lines.push(`  [文件] ${item.name}，${item.data.length} 字节，${mimeType} → ${path}`);
    }
    return lines;
  }

  handleWebhook(_request: Request, _options?: WebhookOptions): Promise<Response> {
    throw new NotImplementedError("the console adapter has no webhooks", "webhook");
  }
  encodeThreadId(_platformData: Record<string, never>): string {
    return CONSOLE_CHANNEL;
  }
  decodeThreadId(threadId: string): Record<string, never> {
    if (threadId !== CONSOLE_CHANNEL) throw new Error(`not a console thread id: ${threadId}`);
    return {};
  }
  channelIdFromThreadId(threadId: string): string {
    this.decodeThreadId(threadId);
    return CONSOLE_CHANNEL;
  }
  isDM(): boolean {
    return true;
  }
  renderFormatted(content: FormattedContent): string {
    return stringifyMarkdown(content);
  }
  async fetchMessages(_threadId: string, _options?: FetchOptions): Promise<FetchResult<ConsoleRaw>> {
    return { messages: [] };
  }
  async fetchThread(): Promise<ThreadInfo> {
    throw new NotImplementedError("the console adapter cannot fetch thread information", "fetchThread");
  }

  parseMessage(raw: ConsoleRaw): Message<ConsoleRaw> {
    const attachments: Attachment[] = raw.file
      ? [{ type: attachmentTypeOf(raw.file.mimeType), name: raw.file.name, size: raw.file.size, mimeType: raw.file.mimeType, fetchData: () => readFile(raw.file!.path) }]
      : [];
    return new Message<ConsoleRaw>({
      id: raw.id,
      threadId: CONSOLE_CHANNEL,
      text: raw.text,
      formatted: parseMarkdown(raw.text),
      raw,
      author: OPERATOR,
      metadata: { dateSent: new Date(raw.time), edited: false },
      attachments,
      isMention: true,
    });
  }

  private async sendRendered(threadId: string, id: string, suffix: string, message: AdapterPostableMessage, withFiles: boolean): Promise<RawMessage<ConsoleRaw>> {
    this.decodeThreadId(threadId);
    const now = new Date();
    const lines = [
      `[${clock(now)} ${this.userName} #${seqPart(id)}${suffix}]`,
      ...this.body(message),
      ...(withFiles ? await this.saveFiles(id, message) : []),
    ];
    if (withFiles) this.setTyping(false);
    await this.sendBlock(lines.join("\n"));
    return { id, threadId, raw: { id, text: lines.slice(1).join("\n"), time: now.getTime() } };
  }

  postMessage(threadId: string, message: AdapterPostableMessage): Promise<RawMessage<ConsoleRaw>> {
    return this.sendRendered(threadId, this.nextId(), "", message, true);
  }

  editMessage(threadId: string, messageId: string, message: AdapterPostableMessage): Promise<RawMessage<ConsoleRaw>> {
    return this.sendRendered(threadId, messageId, " 已编辑", message, false);
  }

  private async sendEvent(threadId: string, messageId: string, suffix: string): Promise<void> {
    this.decodeThreadId(threadId);
    await this.sendBlock(`[${clock(new Date())} ${this.userName} #${seqPart(messageId)} ${suffix}]`);
  }

  deleteMessage(threadId: string, messageId: string): Promise<void> {
    return this.sendEvent(threadId, messageId, "已删除");
  }
  addReaction(threadId: string, messageId: string, emoji: EmojiValue | string): Promise<void> {
    return this.sendEvent(threadId, messageId, `+${defaultEmojiResolver.toGChat(emoji)}`);
  }
  removeReaction(threadId: string, messageId: string, emoji: EmojiValue | string): Promise<void> {
    return this.sendEvent(threadId, messageId, `-${defaultEmojiResolver.toGChat(emoji)}`);
  }
  async startTyping(threadId: string): Promise<void> {
    this.decodeThreadId(threadId);
    if (this.interactive) this.setTyping(true);
  }
}
