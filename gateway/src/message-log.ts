import { and, asc, desc, eq, gt, inArray, lt, notInArray, sql } from "drizzle-orm";
import type { Db } from "./db/index.ts";
import { bridgeDone, messageLog } from "./db/schema.ts";
import type { InboundPayload, MessageKind, OutboundPayload } from "./types.ts";

export type MessageRow = typeof messageLog.$inferSelect;
export type InboundRow = Omit<MessageRow, "payload" | "direction"> & { direction: "in"; payload: InboundPayload };

export type ThreadAggregate = {
  threadId: string;
  channelId: string;
  lastSeq: number;
  lastActiveAt: number;
  inboundCount: number;
  outboundCount: number;
  messageCount: number;
  lastRow: MessageRow | null;
};

export class MessageLog {
  private readonly insertListeners: ((row: MessageRow) => void)[] = [];

  constructor(private readonly db: Db) {}

  onInsert(listener: (row: MessageRow) => void): void {
    this.insertListeners.push(listener);
  }

  private insert(values: typeof messageLog.$inferInsert): number {
    const row = this.db.transaction((tx) => tx.insert(messageLog).values(values).returning().get());
    for (const listener of this.insertListeners) {
      listener(row);
    }
    return row.seq;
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

  threadStats(): { totalThreads: number; totalInbound: number; totalOutbound: number } {
    const row = this.db
      .select({
        totalThreads: sql<number>`count(distinct ${messageLog.threadId})`,
        totalInbound: sql<number>`coalesce(sum(case when ${messageLog.direction} = 'in' then 1 else 0 end), 0)`,
        totalOutbound: sql<number>`coalesce(sum(case when ${messageLog.direction} = 'out' then 1 else 0 end), 0)`,
      })
      .from(messageLog)
      .get();
    return {
      totalThreads: Number(row?.totalThreads ?? 0),
      totalInbound: Number(row?.totalInbound ?? 0),
      totalOutbound: Number(row?.totalOutbound ?? 0),
    };
  }

  listThreads(limit: number): ThreadAggregate[] {
    const rows = this.db
      .select({
        threadId: messageLog.threadId,
        channelId: sql<string>`max(${messageLog.channelId})`,
        lastSeq: sql<number>`max(${messageLog.seq})`,
        lastActiveAt: sql<number>`max(${messageLog.createdAt})`,
        inboundCount: sql<number>`sum(case when ${messageLog.direction} = 'in' then 1 else 0 end)`,
        outboundCount: sql<number>`sum(case when ${messageLog.direction} = 'out' then 1 else 0 end)`,
        messageCount: sql<number>`count(*)`,
      })
      .from(messageLog)
      .groupBy(messageLog.threadId)
      .orderBy(desc(sql`max(${messageLog.createdAt})`), desc(sql`max(${messageLog.seq})`))
      .limit(limit)
      .all();

    if (rows.length === 0) return [];
    const lastSeqs = rows.map((r) => Number(r.lastSeq));
    const latestRows = this.db.select().from(messageLog).where(inArray(messageLog.seq, lastSeqs)).all();
    const bySeq = new Map<number, MessageRow>();
    for (const r of latestRows) bySeq.set(r.seq, r);

    return rows.map((r) => {
      const lastSeq = Number(r.lastSeq);
      const lastRow = bySeq.get(lastSeq) ?? null;
      return {
        threadId: r.threadId,
        channelId: lastRow?.channelId ?? r.channelId,
        lastSeq,
        lastActiveAt: Number(r.lastActiveAt),
        inboundCount: Number(r.inboundCount),
        outboundCount: Number(r.outboundCount),
        messageCount: Number(r.messageCount),
        lastRow,
      };
    });
  }

  threadSummary(threadId: string): ThreadAggregate | null {
    const row = this.db
      .select({
        threadId: messageLog.threadId,
        channelId: sql<string>`max(${messageLog.channelId})`,
        lastSeq: sql<number>`max(${messageLog.seq})`,
        lastActiveAt: sql<number>`max(${messageLog.createdAt})`,
        inboundCount: sql<number>`sum(case when ${messageLog.direction} = 'in' then 1 else 0 end)`,
        outboundCount: sql<number>`sum(case when ${messageLog.direction} = 'out' then 1 else 0 end)`,
        messageCount: sql<number>`count(*)`,
      })
      .from(messageLog)
      .where(eq(messageLog.threadId, threadId))
      .groupBy(messageLog.threadId)
      .get();
    if (!row) return null;
    const lastSeq = Number(row.lastSeq);
    const lastRow = this.db.select().from(messageLog).where(eq(messageLog.seq, lastSeq)).get() ?? null;
    return {
      threadId: row.threadId,
      channelId: lastRow?.channelId ?? row.channelId,
      lastSeq,
      lastActiveAt: Number(row.lastActiveAt),
      inboundCount: Number(row.inboundCount),
      outboundCount: Number(row.outboundCount),
      messageCount: Number(row.messageCount),
      lastRow,
    };
  }

  threadMessages(threadId: string, limit: number, before?: number, search?: string): { rows: MessageRow[]; hasMore: boolean } {
    const q = search?.trim().toLowerCase();
    const where = and(
      eq(messageLog.threadId, threadId),
      before !== undefined ? lt(messageLog.seq, before) : undefined,
      q
        ? sql`(lower(coalesce(json_extract(${messageLog.payload}, '$.text'), '')) like ${`%${q}%`}
            or lower(coalesce(json_extract(${messageLog.payload}, '$.sender.name'), '')) like ${`%${q}%`}
            or lower(coalesce(json_extract(${messageLog.payload}, '$.sender.id'), '')) like ${`%${q}%`})`
        : undefined,
    );
    const fetched = this.db
      .select()
      .from(messageLog)
      .where(where)
      .orderBy(desc(messageLog.seq))
      .limit(limit + 1)
      .all();
    const hasMore = fetched.length > limit;
    const rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse();
    return { rows, hasMore };
  }
}
