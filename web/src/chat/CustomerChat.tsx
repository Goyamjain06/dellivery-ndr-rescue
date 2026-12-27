import { useEffect, useRef, useState } from "react";
import { useEventStream } from "../lib/api";
import { clock } from "../lib/format";
import "./chat.css";

interface ChatMessage {
  id: number;
  from: "me" | "bot" | "ops" | "system";
  text: string;
  at: string;
}
interface ChatState {
  brand: string;
  awb: string;
  status: string;
  optedOut: boolean;
  messages: ChatMessage[];
}

/** The customer's side: a WhatsApp-style chat (stand-in for the WhatsApp Business channel). */
export function CustomerChat({ token }: { token: string }) {
  const [chat, setChat] = useState<ChatState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [pendingText, setPendingText] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);

  const load = () =>
    fetch(`/api/chat/${token}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(r.status === 404 ? "This chat link isn't valid any more." : "Couldn't load the chat.");
        return r.json();
      })
      .then((c: ChatState) => {
        setChat(c);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));

  useEffect(() => {
    void load();
  }, [token]);
  useEventStream(`/api/chat/${token}/stream`, () => void load());
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight, behavior: "smooth" });
  }, [chat?.messages.length, pendingText]);

  const send = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    setPendingText(t);
    setText("");
    try {
      const r = await fetch(`/api/chat/${token}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: t }),
      });
      if (!r.ok) throw new Error("Message not sent. Check your connection and try again.");
      await load();
    } catch (err) {
      setError((err as Error).message);
      setText(t);
    } finally {
      setPendingText(null);
      setSending(false);
    }
  };

  return (
    <div className="wa">
      <header className="wa-head">
        <div className="wa-avatar" aria-hidden="true">
          {chat?.brand?.[0] ?? "D"}
        </div>
        <div className="wa-title">
          <strong>Dellivery · {chat?.brand ?? "your order"}</strong>
          <span>{chat ? `Order ${chat.awb}` : "Loading…"}</span>
        </div>
      </header>

      <div className="wa-body" ref={list} aria-live="polite">
        <div className="wa-notice">Messages about your delivery. Dellivery will never ask for your OTP, card number or UPI PIN.</div>
        {chat?.messages.map((m) => (
          <div key={m.id} className={`wa-msg ${m.from === "me" ? "me" : "them"}`}>
            {m.from === "ops" && <span className="wa-from">Delivery support</span>}
            <span className="wa-text">{m.text}</span>
            <time className="wa-time" dateTime={m.at}>
              {clock(m.at)}
            </time>
          </div>
        ))}
        {pendingText && (
          <div className="wa-msg me pending">
            <span className="wa-text">{pendingText}</span>
            <time className="wa-time">sending</time>
          </div>
        )}
        {sending && (
          <div className="wa-typing" aria-label="Dellivery is typing">
            <i />
            <i />
            <i />
          </div>
        )}
        {error && <div className="wa-error">{error}</div>}
      </div>

      {chat?.optedOut ? (
        <div className="wa-closed">You've unsubscribed from messages about this order.</div>
      ) : (
        <form className="wa-compose" onSubmit={send}>
          <label className="visually-hidden" htmlFor="wa-input">
            Message
          </label>
          <textarea
            id="wa-input"
            rows={1}
            value={text}
            placeholder="Message"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button type="submit" disabled={!text.trim() || sending} aria-label="Send">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path fill="currentColor" d="M3.4 20.4 21 12 3.4 3.6 3.4 10l12.6 2-12.6 2z" />
            </svg>
          </button>
        </form>
      )}
    </div>
  );
}
