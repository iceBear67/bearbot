import { and, asc, desc, eq, gt, inArray, lt, notInArray, sql } from "drizzle-orm";
import type { Db } from "./db/index.ts";
import { bridgeDone, messageLog } from "./db/schema.ts";
import type { InboundPayload, MessageKind, OutboundPayload } from "./types.ts";

export type MessageRow = typeof messageLog.$inferSelect;
export type InboundRow = Omit<MessageRow, "payload" | "direction"> & { direction: "in"; payload: InboundPayload };

export class MessageLog {
  constructor(private readonly db: Db) {}

  private insert(values: typeof messageLog.$inferInsert): number {
    return this.db.transaction((tx) => tx.insert(messageLog).values(values).returning({ seq: messageLog.seq }).get().seq);
  }

  insertInbound(row: {
    kind: MessageKind;
    threadId: string;
    channelId: string;
    messageId: string;
    payload: InboundPayload;
    createdAt: number;
    quoteId: string | null;
  }): number {
    return this.insert({ direction: "in", ...row });
  }

  insertOutbound(row: { threadId: string; channelId: string; messageId: string; payload: OutboundPayload; quoteId: string | null }): number {
    return this.insert({ direction: "out", kind: "message", createdAt: Date.now(), ...row });
  }

  updatePayload(seq: number, payload: InboundPayload): void {
    this.db.update(messageLog).set({ payload }).where(eq(messageLog.seq, seq)).run();
  }

  inboundAfter(seq: number, limit: number): InboundRow[] {
    return this.db.select().from(messageLog).where(and(eq(messageLog.direction, "in"), gt(messageLog.seq, seq))).orderBy(asc(messageLog.seq)).limit(limit).all() as InboundRow[];
  }

  inboundToSend(seq: number, limit: number): InboundRow[] {
    return this.db
      .select()
      .from(messageLog)
      .where(and(eq(messageLog.direction, "in"), gt(messageLog.seq, seq), notInArray(messageLog.seq, this.db.select({ seq: bridgeDone.seq }).from(bridgeDone))))
      .orderBy(asc(messageLog.seq))
      .limit(limit)
      .all() as InboundRow[];
  }

  history(target: { threadId?: string; channelId?: string }, limit: number, before?: number): MessageRow[] {
    const where = and(
      target.threadId !== undefined ? eq(messageLog.threadId, target.threadId) : eq(messageLog.channelId, target.channelId!),
      before !== undefined ? lt(messageLog.seq, before) : undefined,
    );
    return this.db.select().from(messageLog).where(where).orderBy(desc(messageLog.seq)).limit(limit).all().reverse();
  }

  private findByScope(scope: "threadId" | "channelId", id: string, messageId: string): MessageRow | undefined {
    return this.db
      .select()
      .from(messageLog)
      .where(and(eq(messageLog[scope], id), eq(messageLog.messageId, messageId), inArray(messageLog.kind, ["message", "command"])))
      .orderBy(desc(messageLog.seq))
      .limit(1)
      .get();
  }

  findMessage(threadId: string, messageId: string): MessageRow | undefined {
    return this.findByScope("threadId", threadId, messageId);
  }

  findMessageInChannel(channelId: string, messageId: string): MessageRow | undefined {
    return this.findByScope("channelId", channelId, messageId);
  }

  lastSender(identity: string): InboundPayload["sender"] | undefined {
    const rows = this.db
      .select({ payload: messageLog.payload })
      .from(messageLog)
      .where(and(eq(messageLog.direction, "in"), sql`json_extract(${messageLog.payload}, '$.sender.id') = ${identity}`))
      .orderBy(desc(messageLog.seq))
      .limit(1)
      .all() as { payload: InboundPayload }[];
    return rows[0]?.payload.sender;
  }

  findByQuoteId(threadId: string, quoteId: string): MessageRow | undefined {
    return this.db.select().from(messageLog).where(and(eq(messageLog.threadId, threadId), eq(messageLog.quoteId, quoteId))).orderBy(desc(messageLog.seq)).limit(1).get();
  }

  threadsOf(channelId: string, limit: number): { thread: string; lastActiveAt: number }[] {
    return this.db
      .select({ thread: messageLog.threadId, lastActiveAt: sql<number>`max(${messageLog.createdAt})` })
      .from(messageLog)
      .where(eq(messageLog.channelId, channelId))
      .groupBy(messageLog.threadId)
      .orderBy(desc(sql`max(${messageLog.createdAt})`))
      .limit(limit)
      .all();
  }

  pendingInbound(): InboundRow[] {
    return this.db
      .select()
      .from(messageLog)
      .where(and(eq(messageLog.direction, "in"), sql`json_extract(${messageLog.payload}, '$.pending') = 1`))
      .orderBy(asc(messageLog.seq))
      .all() as InboundRow[];
  }

  deleteOlderThan(cutoff: number): number {
    return this.db.delete(messageLog).where(lt(messageLog.createdAt, cutoff)).run().changes;
  }
}
