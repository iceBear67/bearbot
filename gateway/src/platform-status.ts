import { errorText } from "./log.ts";
import type { PlatformState, PlatformStatus } from "./types.ts";

export class StatusRecorder {
  private state: PlatformState;
  private since = new Date();
  private lastDisconnectAt: Date | null = null;
  private lastReconnectAt: Date | null = null;
  private lastError: string | null = null;
  private lastErrorAt: Date | null = null;
  private everConnected = false;

  constructor(
    readonly name: string,
    initial: PlatformState,
  ) {
    this.state = initial;
  }

  set(state: PlatformState): void {
    if (state !== this.state) {
      this.state = state;
      this.since = new Date();
    }
  }

  connecting(): void {
    if (this.state !== "connected") this.set("connecting");
  }

  connected(): void {
    if (this.state === "connected") return;
    if (this.everConnected) this.lastReconnectAt = new Date();
    this.everConnected = true;
    this.set("connected");
  }

  disconnected(error?: unknown): void {
    if (this.state === "connected") this.lastDisconnectAt = new Date();
    if (error !== undefined) this.recordError(error);
    this.set("disconnected");
  }

  failed(error: unknown): void {
    if (this.state === "connected") this.lastDisconnectAt = new Date();
    this.recordError(error);
    this.set("error");
  }

  recordError(error: unknown): void {
    this.lastError = typeof error === "string" ? error : errorText(error);
    this.lastErrorAt = new Date();
  }

  snapshot(): PlatformStatus {
    return {
      name: this.name,
      state: this.state,
      since: this.since.toISOString(),
      lastDisconnectAt: this.lastDisconnectAt?.toISOString() ?? null,
      lastReconnectAt: this.lastReconnectAt?.toISOString() ?? null,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt?.toISOString() ?? null,
    };
  }
}
