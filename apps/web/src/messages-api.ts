import { apiUrl } from "./api-url";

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

async function unwrap<T>(res: Response, fallback: string): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? fallback);
  }
  return (await res.json()) as T;
}

export async function fetchConversations(): Promise<WireConversationSummary[]> {
  return unwrap(await fetch(apiUrl("/api/messages/conversations")), "Chargement des conversations impossible.");
}

export async function fetchMessages(memberId?: string): Promise<WireMessage[]> {
  const qs = memberId ? `?memberId=${encodeURIComponent(memberId)}` : "";
  return unwrap(await fetch(apiUrl(`/api/messages${qs}`)), "Chargement des messages impossible.");
}

export async function sendMessage(body: string, memberId?: string): Promise<WireMessage> {
  return unwrap(
    await fetch(apiUrl("/api/messages"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body, memberId }),
    }),
    "Envoi impossible.",
  );
}

export async function markConversationRead(memberId?: string): Promise<void> {
  await fetch(apiUrl("/api/messages/read"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memberId }),
  });
}

export async function fetchUnreadMessageCount(): Promise<number> {
  const res = await fetch(apiUrl("/api/messages/unread-count"));
  if (!res.ok) return 0;
  const data = (await res.json()) as { count: number };
  return data.count;
}

/** Live push: a new chat message landed in a conversation this viewer can see (own thread, or any thread if admin). */
export function subscribeChatEvents(onMessage: (memberId: string, message: WireMessage) => void): () => void {
  const source = new EventSource(apiUrl("/api/messages/events"));
  source.addEventListener("chat", (ev) => {
    try {
      const data = JSON.parse((ev as MessageEvent).data) as { memberId: string; message: WireMessage };
      onMessage(data.memberId, data.message);
    } catch {
      // ignore malformed events
    }
  });
  return () => source.close();
}
