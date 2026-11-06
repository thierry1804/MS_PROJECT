import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { getCurrentUser } from "../auth";
import { isDesktopShell } from "../api-url";
import {
  fetchConversations,
  fetchMessages,
  markConversationRead,
  sendMessage,
  subscribeChatEvents,
  type WireConversationSummary,
  type WireMessage,
} from "../messages-api";
import "../styles/chat.css";

const TIME_FMT = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit" });
const DATE_FMT = new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "short" });

function fmtTimestamp(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? TIME_FMT.format(d) : `${DATE_FMT.format(d)} ${TIME_FMT.format(d)}`;
}

const URL_RE = /(https?:\/\/\S+)/g;

/**
 * Plain-text message bodies, but a shared link (e.g. "Contacter le responsable")
 * should still be clickable. `String.split` with a capturing group interleaves
 * [plain, captured, plain, captured, ...] — odd indices are always the URLs, so
 * parity decides the branch (a stateful `.test()` on the same global-flag regex
 * would give wrong answers across calls; this avoids that entirely).
 */
function linkifyMessage(body: string): ReactNode[] {
  return body.split(URL_RE).map((part, i) =>
    i % 2 === 1 ? (
      <a key={i} href={part} target="_blank" rel="noreferrer">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

interface NavState {
  memberId?: string;
  prefill?: string;
}

export function MessagesView() {
  const { role, id: myId } = getCurrentUser();
  const location = useLocation();
  const navState = (location.state as NavState | null) ?? null;

  if (isDesktopShell()) {
    return (
      <>
        <div className="view-header">
          <h1>Messages</h1>
        </div>
        <div className="view-body">
          <p className="chat-denied">La messagerie interne n'existe pas en mode desktop (application locale mono-utilisateur).</p>
        </div>
      </>
    );
  }

  if (role === "admin") return <AdminInbox myId={myId} initialMemberId={navState?.memberId} initialDraft={navState?.prefill} />;
  return (
    <>
      <div className="view-header">
        <h1>Messages</h1>
        <span className="sub">Discutez directement avec un administrateur.</span>
      </div>
      <div className="view-body chat-body chat-body-single">
        <ChatThread myId={myId} title="Les administrateurs" initialDraft={navState?.prefill} />
      </div>
    </>
  );
}

function AdminInbox({
  myId,
  initialMemberId,
  initialDraft,
}: {
  myId: string | null;
  initialMemberId?: string;
  initialDraft?: string;
}) {
  const [conversations, setConversations] = useState<WireConversationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string | null>(initialMemberId ?? null);

  async function reload() {
    try {
      const list = await fetchConversations();
      setConversations(list);
      setSelected((cur) => cur ?? initialMemberId ?? list.find((c) => c.unreadCount > 0)?.memberId ?? list[0]?.memberId ?? null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  useEffect(() => {
    return subscribeChatEvents(() => void reload());
  }, []);

  const selectedConversation = conversations.find((c) => c.memberId === selected);

  return (
    <>
      <div className="view-header">
        <h1>Messages</h1>
        <span className="sub">Conversations avec les membres.</span>
      </div>
      <div className="view-body chat-body">
        <aside className="chat-list">
          {loading && <p className="chat-empty-hint">Chargement…</p>}
          {!loading && conversations.length === 0 && <p className="chat-empty-hint">Aucun membre.</p>}
          {conversations.map((c) => (
            <button
              key={c.memberId}
              type="button"
              className={`chat-list-item${c.memberId === selected ? " active" : ""}`}
              onClick={() => setSelected(c.memberId)}
            >
              <span className="chat-list-name">{c.memberLabel}</span>
              <span className="chat-list-preview">{c.lastMessagePreview ?? "Aucun message"}</span>
              {c.unreadCount > 0 && <span className="chat-list-badge">{c.unreadCount > 9 ? "9+" : c.unreadCount}</span>}
            </button>
          ))}
        </aside>
        {selectedConversation ? (
          <ChatThread
            key={selectedConversation.memberId}
            myId={myId}
            memberId={selectedConversation.memberId}
            title={selectedConversation.memberLabel}
            initialDraft={selectedConversation.memberId === initialMemberId ? initialDraft : undefined}
          />
        ) : (
          <div className="chat-thread chat-thread-empty">
            <p className="chat-empty-hint">Sélectionnez une conversation.</p>
          </div>
        )}
      </div>
    </>
  );
}

function ChatThread({
  myId,
  memberId,
  title,
  initialDraft,
}: {
  myId: string | null;
  memberId?: string;
  title: string;
  initialDraft?: string;
}) {
  const [messages, setMessages] = useState<WireMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState(initialDraft ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  async function load() {
    try {
      setMessages(await fetchMessages(memberId));
      await markConversationRead(memberId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Chargement impossible.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberId]);

  useEffect(() => {
    return subscribeChatEvents((eventMemberId) => {
      if (memberId && eventMemberId !== memberId) return;
      void load();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setSending(true);
    setError(null);
    try {
      await sendMessage(text, memberId);
      setDraft("");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Envoi impossible.");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="chat-thread">
      <div className="chat-thread-head">
        <span>{title}</span>
      </div>

      <div className="chat-messages">
        {loading && <p className="chat-empty-hint">Chargement…</p>}
        {!loading && messages.length === 0 && <p className="chat-empty-hint">Aucun message encore. Dites bonjour !</p>}
        {messages.map((m) => {
          const mine = m.senderId === myId;
          return (
            <div key={m.id} className={`chat-bubble-row${mine ? " mine" : ""}`}>
              <div className="chat-bubble">
                {!mine && <span className="chat-bubble-sender">{m.senderLabel}</span>}
                <span className="chat-bubble-body">{linkifyMessage(m.body)}</span>
                <span className="chat-bubble-time">{fmtTimestamp(m.createdAt)}</span>
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {error && <p className="chat-error">{error}</p>}

      <form className="chat-composer" onSubmit={submit}>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Écrire un message…"
          rows={1}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void submit(e as unknown as FormEvent);
            }
          }}
        />
        <button type="submit" disabled={!draft.trim() || sending}>
          Envoyer
        </button>
      </form>
    </div>
  );
}
