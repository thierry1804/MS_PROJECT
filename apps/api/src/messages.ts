import type { FastifyReply } from "fastify";
import type { AppPrismaClient } from "./db.js";

export interface WireMessage {
  id: string;
  senderId: string;
  senderLabel: string;
  body: string;
  createdAt: string;
}

export interface WireConversationSummary {
  memberId: string;
  memberLabel: string;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  unreadCount: number;
}

async function labelFor(prisma: AppPrismaClient, userId: string): Promise<string> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
  return u?.name || u?.email || userId;
}

export async function getOrCreateConversation(prisma: AppPrismaClient, memberId: string) {
  return prisma.conversation.upsert({
    where: { memberId },
    update: {},
    create: { memberId },
  });
}

export async function getMessages(prisma: AppPrismaClient, memberId: string): Promise<WireMessage[]> {
  const conversation = await getOrCreateConversation(prisma, memberId);
  const rows = await prisma.message.findMany({
    where: { conversationId: conversation.id },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  const senderIds = [...new Set(rows.map((r) => r.senderId))];
  const senders = await prisma.user.findMany({ where: { id: { in: senderIds } }, select: { id: true, name: true, email: true } });
  const labelById = new Map(senders.map((s) => [s.id, s.name || s.email]));
  return rows.map((r) => ({
    id: r.id,
    senderId: r.senderId,
    senderLabel: labelById.get(r.senderId) ?? r.senderId,
    body: r.body,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function sendMessage(
  prisma: AppPrismaClient,
  memberId: string,
  senderId: string,
  body: string,
): Promise<WireMessage> {
  const conversation = await getOrCreateConversation(prisma, memberId);
  const row = await prisma.message.create({ data: { conversationId: conversation.id, senderId, body } });
  // Sending counts as having read your own message.
  await prisma.conversationRead.upsert({
    where: { conversationId_userId: { conversationId: conversation.id, userId: senderId } },
    update: { lastReadAt: row.createdAt },
    create: { conversationId: conversation.id, userId: senderId, lastReadAt: row.createdAt },
  });
  return {
    id: row.id,
    senderId,
    senderLabel: await labelFor(prisma, senderId),
    body: row.body,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function markRead(prisma: AppPrismaClient, memberId: string, userId: string): Promise<void> {
  const conversation = await getOrCreateConversation(prisma, memberId);
  await prisma.conversationRead.upsert({
    where: { conversationId_userId: { conversationId: conversation.id, userId } },
    update: { lastReadAt: new Date() },
    create: { conversationId: conversation.id, userId, lastReadAt: new Date() },
  });
}

async function unreadCountFor(prisma: AppPrismaClient, conversationId: string, userId: string): Promise<number> {
  const read = await prisma.conversationRead.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  });
  return prisma.message.count({
    where: {
      conversationId,
      senderId: { not: userId },
      createdAt: read ? { gt: read.lastReadAt } : undefined,
    },
  });
}

/** Admin inbox: one row per member who has (or can have) a conversation. */
export async function listConversationsForAdmin(
  prisma: AppPrismaClient,
  viewerId: string,
): Promise<WireConversationSummary[]> {
  const members = await prisma.user.findMany({ where: { role: "member" }, select: { id: true, name: true, email: true } });
  const out: WireConversationSummary[] = [];
  for (const m of members) {
    const conversation = await prisma.conversation.findUnique({ where: { memberId: m.id } });
    if (!conversation) {
      out.push({ memberId: m.id, memberLabel: m.name || m.email, lastMessageAt: null, lastMessagePreview: null, unreadCount: 0 });
      continue;
    }
    const last = await prisma.message.findFirst({ where: { conversationId: conversation.id }, orderBy: { createdAt: "desc" } });
    const unreadCount = await unreadCountFor(prisma, conversation.id, viewerId);
    out.push({
      memberId: m.id,
      memberLabel: m.name || m.email,
      lastMessageAt: last?.createdAt.toISOString() ?? null,
      lastMessagePreview: last?.body.slice(0, 120) ?? null,
      unreadCount,
    });
  }
  out.sort((a, b) => (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""));
  return out;
}

/** For a member: their own conversation's unread count. For an admin: summed across every conversation. */
export async function getUnreadCount(prisma: AppPrismaClient, userId: string, role: string): Promise<number> {
  if (role === "admin") {
    const conversations = await prisma.conversation.findMany({ select: { id: true } });
    let total = 0;
    for (const c of conversations) total += await unreadCountFor(prisma, c.id, userId);
    return total;
  }
  const conversation = await getOrCreateConversation(prisma, userId);
  return unreadCountFor(prisma, conversation.id, userId);
}

/**
 * Tiny dedicated SSE hub for chat, separate from events.ts (portfolio real-time):
 * unlike a portfolio push (safe to broadcast to everyone, since GET /api/portfolio
 * re-scopes per caller), a chat message must only reach the conversation's member
 * and the admins — so each client record carries the identity needed to filter.
 */
interface ChatClient {
  reply: FastifyReply;
  userId: string;
  role: string;
}

const clients = new Set<ChatClient>();
const PING_MS = 20_000;

setInterval(() => {
  for (const c of clients) {
    try {
      c.reply.raw.write(": ping\n\n");
    } catch {
      clients.delete(c);
    }
  }
}, PING_MS);

export function addChatClient(reply: FastifyReply, userId: string, role: string): void {
  clients.add({ reply, userId, role });
}

export function removeChatClient(reply: FastifyReply): void {
  for (const c of clients) if (c.reply === reply) clients.delete(c);
}

export function broadcastChatMessage(memberId: string, message: WireMessage): void {
  const payload = `event: chat\ndata: ${JSON.stringify({ memberId, message })}\n\n`;
  for (const c of clients) {
    if (c.userId !== memberId && c.role !== "admin") continue;
    try {
      c.reply.raw.write(payload);
    } catch {
      clients.delete(c);
    }
  }
}
