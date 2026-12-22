import { and, asc, eq, inArray, isNull, lte } from "drizzle-orm";
import type { Db } from "./db/index.ts";
import { admin, binding, bridgeCursor, bridgeDone, classifierRule, classifierSetting, maintenanceNotice } from "./db/schema.ts";
import { isoLocal } from "./time.ts";
import type { AdminInfo, ClassifierInfo, Interrupt, ReplyMode, Trigger, WireBinding } from "./types.ts";

export const CONSOLE_PLATFORM = "console";
export const CONSOLE_CHANNEL = "console:main";
export const CONSOLE_OPERATOR = "console:operator";
export const CONSOLE_CHANNEL_NAME = "控制台";

export type AdminRow = typeof admin.$inferSelect;
export type BindingRow = typeof binding.$inferSelect;
export type ClassifierSettingRow = typeof classifierSetting.$inferSelect;

export function platformOf(id: string): string {
  const i = id.indexOf(":");
  return i < 0 ? id : id.slice(0, i);
}

export class Repo {
  constructor(
    private readonly db: Db,
    private readonly options: { consoleEnabled: boolean; classifierEnabledDefault: boolean; platforms: ReadonlySet<string> },
  ) {}

  adminRows(): AdminRow[] {
    return this.db.select().from(admin).orderBy(asc(admin.addedAt), asc(admin.identity)).all();
  }
  adminRow(identity: string): AdminRow | undefined {
    return this.db.select().from(admin).where(eq(admin.identity, identity)).get();
  }
  isBuiltinAdmin(identity: string): boolean {
    return this.options.consoleEnabled && identity === CONSOLE_OPERATOR;
  }
  isAdmin(identity: string): boolean {
    return this.isBuiltinAdmin(identity) || this.adminRow(identity) !== undefined;
  }
  adminIdentities(): string[] {
    const ids = this.adminRows().map((r) => r.identity);
    if (this.options.consoleEnabled) ids.push(CONSOLE_OPERATOR);
    return ids;
  }

  adminInfos(): AdminInfo[] {
    const infos: AdminInfo[] = this.adminRows().map((r) => ({
      identity: r.identity,
      displayName: r.displayName,
      notifyThread: r.notifyThread,
      addedBy: r.addedBy,
      addedAt: isoLocal(new Date(r.addedAt)),
      builtin: false,
    }));
    if (this.options.consoleEnabled) {
      infos.push({ identity: CONSOLE_OPERATOR, displayName: CONSOLE_CHANNEL_NAME, notifyThread: CONSOLE_CHANNEL, addedBy: null, addedAt: null, builtin: true });
    }
    return infos;
  }

  notifyThreads(): string[] {
    return [...new Set(this.adminInfos().map((a) => a.notifyThread).filter((t): t is string => t !== null))];
  }

  putAdmin(row: { identity: string; displayName: string | null; notifyThread: string | null; addedBy: string }): void {
    this.db
      .insert(admin)
      .values({ ...row, addedAt: Date.now() })
      .onConflictDoUpdate({ target: admin.identity, set: { displayName: row.displayName, notifyThread: row.notifyThread } })
      .run();
  }

  addAdmin(row: { identity: string; displayName: string | null; addedBy: string }): boolean {
    return this.db.insert(admin).values({ ...row, notifyThread: null, addedAt: Date.now() }).onConflictDoNothing().run().changes > 0;
  }

  removeAdmin(identity: string): boolean {
    return this.db.delete(admin).where(eq(admin.identity, identity)).run().changes > 0;
  }

  binding(channelId: string): BindingRow | undefined {
    const row = this.db.select().from(binding).where(eq(binding.channelId, channelId)).get();
    return row && this.options.platforms.has(row.platform) ? row : undefined;
  }

  bindings(): BindingRow[] {
    return this.db
      .select()
      .from(binding)
      .orderBy(asc(binding.createdAt), asc(binding.channelId))
      .all()
      .filter((r) => this.options.platforms.has(r.platform));
  }

  wireBindings(): WireBinding[] {
    return this.bindings().map((r) => ({
      channel: r.channelId,
      name: r.channelName,
      platform: r.platform,
      trigger: r.trigger,
      prefix: r.prefix,
      replyMode: r.replyMode,
      interrupt: r.interrupt,
    }));
  }

  putBinding(row: {
    channelId: string;
    platform: string;
    channelName: string | null;
    trigger: Trigger;
    prefix: string | null;
    replyMode: ReplyMode;
    interrupt: Interrupt;
    createdBy: string;
  }): void {
    const { channelName, trigger, prefix, replyMode, interrupt } = row;
    this.db
      .insert(binding)
      .values({ ...row, createdAt: Date.now() })
      .onConflictDoUpdate({ target: binding.channelId, set: { channelName, trigger, prefix, replyMode, interrupt } })
      .run();
  }

  setBindingChannelNameIfNull(channelId: string, channelName: string): boolean {
    if (!this.db.$client.open) return false;
    return this.db.update(binding).set({ channelName }).where(and(eq(binding.channelId, channelId), isNull(binding.channelName))).run().changes > 0;
  }

  updateBindingChannelName(channelId: string, channelName: string | null): boolean {
    if (!this.db.$client.open) return false;
    return this.db.update(binding).set({ channelName }).where(eq(binding.channelId, channelId)).run().changes > 0;
  }

  deleteBinding(channelId: string): boolean {
    return this.db.delete(binding).where(eq(binding.channelId, channelId)).run().changes > 0;
  }

  ensureConsoleBinding(): void {
    this.db
      .insert(binding)
      .values({
        channelId: CONSOLE_CHANNEL,
        platform: CONSOLE_PLATFORM,
        channelName: CONSOLE_CHANNEL_NAME,
        trigger: "all",
        prefix: null,
        replyMode: "final",
        interrupt: "queue",
        createdBy: CONSOLE_OPERATOR,
        createdAt: Date.now(),
      })
      .onConflictDoNothing()
      .run();
  }

  classifierSetting(): ClassifierSettingRow | undefined {
    return this.db.select().from(classifierSetting).where(eq(classifierSetting.id, 1)).get();
  }

  classifier(): ClassifierInfo {
    const setting = this.classifierSetting();
    const rules = this.db
      .select({ pattern: classifierRule.pattern, action: classifierRule.action })
      .from(classifierRule)
      .orderBy(asc(classifierRule.createdAt), asc(classifierRule.pattern))
      .all();
    return { enabled: setting ? setting.enabled : this.options.classifierEnabledDefault, rules };
  }

  setClassifierEnabled(enabled: boolean, by: string): void {
    const updatedAt = Date.now();
    this.db
      .insert(classifierSetting)
      .values({ id: 1, enabled, updatedBy: by, updatedAt })
      .onConflictDoUpdate({ target: classifierSetting.id, set: { enabled, updatedBy: by, updatedAt } })
      .run();
  }

  putRules(patterns: string[], action: "allow" | "deny", by: string): void {
    this.db.transaction((tx) => {
      for (const pattern of patterns) {
        const createdAt = Date.now();
        tx.insert(classifierRule)
          .values({ pattern, action, createdBy: by, createdAt })
          .onConflictDoUpdate({ target: classifierRule.pattern, set: { action, createdBy: by, createdAt } })
          .run();
      }
    });
  }

  clearRules(patterns: string[]): { removed: string[]; missing: string[] } {
    return this.db.transaction((tx) => {
      const existing = new Set(
        tx.select({ pattern: classifierRule.pattern }).from(classifierRule).where(inArray(classifierRule.pattern, patterns)).all().map((r) => r.pattern),
      );
      if (existing.size > 0) tx.delete(classifierRule).where(inArray(classifierRule.pattern, [...existing])).run();
      return { removed: patterns.filter((p) => existing.has(p)), missing: patterns.filter((p) => !existing.has(p)) };
    });
  }

  takeMaintenanceNotice(channelId: string): boolean {
    return this.db.insert(maintenanceNotice).values({ channelId }).onConflictDoNothing().run().changes === 1;
  }

  clearMaintenanceNotices(): void {
    this.db.delete(maintenanceNotice).run();
  }

  ack(seq: number, done: readonly number[]): number {
    return this.db.transaction((tx) => {
      const next = Math.max(tx.select().from(bridgeCursor).where(eq(bridgeCursor.id, 1)).get()?.ackedSeq ?? 0, seq);
      tx.insert(bridgeCursor).values({ id: 1, ackedSeq: next }).onConflictDoUpdate({ target: bridgeCursor.id, set: { ackedSeq: next } }).run();
      const above = done.filter((value) => value > next);
      if (above.length > 0) tx.insert(bridgeDone).values(above.map((value) => ({ seq: value }))).onConflictDoNothing().run();
      tx.delete(bridgeDone).where(lte(bridgeDone.seq, next)).run();
      return next;
    });
  }
}
