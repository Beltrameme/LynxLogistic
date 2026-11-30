// Campo de escritura: multilínea con crecimiento automático, Enter para
// enviar y Shift+Enter para bajar de línea, emojis insertados en la posición
// del cursor, y el límite de caracteres ya existente. El borrador vive en el
// estado del que llama (Charla, en MensajesPage): como no se reinicia con
// cada vuelta del polling, sobrevive mientras la charla se actualiza sola.
import React, { useEffect, useRef, useState } from "react";
import Button from "../ui/Button";
import EmojiPicker from "./EmojiPicker";
import ReplyPreview from "./ReplyPreview";

const MIN_H = 44;
const MAX_H = 160;

const fieldStyle: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", borderRadius: "12px", border: "1px solid var(--border)",
  background: "var(--surface-alt)", color: "var(--text-primary)", padding: "10px 12px", font: "inherit", fontSize: "14px",
  resize: "none", overflowY: "auto", lineHeight: 1.4,
};
const small: React.CSSProperties = { minHeight: "36px", padding: "6px 12px", fontSize: "13px" };
const emojiButtonStyle: React.CSSProperties = {
  minHeight: "36px", minWidth: "36px", padding: 0, fontSize: "18px", borderRadius: "10px",
  border: "1px solid var(--border)", background: "transparent", cursor: "pointer", lineHeight: 1,
};

export default function MessageInput({
  value, onChange, onSend, busy, maxLength, replyingTo = null, onCancelReply,
}: {
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  busy: boolean;
  maxLength: number;
  // El mensaje elegido con «Responder» (null: no se está respondiendo nada).
  replyingTo?: { id: number; authorName: string; body: string } | null;
  onCancelReply?: () => void;
}) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pendingCaret, setPendingCaret] = useState<number | null>(null);

  // Elegir «Responder» enfoca el campo, sin tocar lo que ya se estuviera
  // escribiendo (texto y cita viven en estados separados, en quien llama).
  useEffect(() => {
    if (replyingTo) taRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replyingTo?.id]);

  // Crece hasta MAX_H y de ahí en más scrollea adentro (no empuja el resto).
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, MIN_H), MAX_H)}px`;
  }, [value]);

  // Después de insertar un emoji, el cursor queda justo detrás de él (no al
  // final del texto).
  useEffect(() => {
    if (pendingCaret == null) return;
    const el = taRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(pendingCaret, pendingCaret);
    }
    setPendingCaret(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingCaret]);

  const insertarEmoji = (emoji: string) => {
    const el = taRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const next = value.slice(0, start) + emoji + value.slice(end);
    if (next.length > maxLength) return; // respeta el límite existente
    onChange(next);
    setPendingCaret(start + emoji.length);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      onSend();
      return;
    }
    if (e.key === "Escape" && replyingTo && onCancelReply) {
      e.preventDefault();
      onCancelReply();
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
      {replyingTo ? (
        <ReplyPreview authorName={replyingTo.authorName} body={replyingTo.body} available onCancel={onCancelReply} />
      ) : null}
      <div style={{ position: "relative", display: "flex", gap: "8px", alignItems: "flex-end" }}>
        {pickerOpen ? <EmojiPicker onPick={insertarEmoji} onClose={() => setPickerOpen(false)} /> : null}
        <button type="button" aria-label="Emojis" aria-pressed={pickerOpen} style={emojiButtonStyle} onClick={() => setPickerOpen((v) => !v)}>
          😊
        </button>
        <textarea
          ref={taRef}
          aria-label="Mensaje"
          style={{ ...fieldStyle, minHeight: `${MIN_H}px`, maxHeight: `${MAX_H}px`, flex: 1 }}
          placeholder="Escribí un mensaje (Enter envía, Shift+Enter baja de línea)"
          value={value}
          maxLength={maxLength}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <Button style={small} disabled={!value.trim() || busy} onClick={onSend}>{busy ? "Enviando…" : "Enviar"}</Button>
      </div>
    </div>
  );
}
