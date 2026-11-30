// Una burbuja de mensaje: propia o recibida, agrupada o con cabecera (autor
// + hora). Nunca inventa estados de entrega/lectura que el backend no manda:
// solo pinta lo que ya viaja en el mensaje.
import React from "react";
import type { Message } from "./chatTypes";
import { linkifyText } from "./linkify";
import Avatar from "./Avatar";
import ReplyPreview from "./ReplyPreview";

function hora(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("es-AR", { hour: "2-digit", minute: "2-digit" }).format(d);
}

function Cuerpo({ body }: { body: string }) {
  const segmentos = linkifyText(body);
  return (
    <>
      {segmentos.map((s, i) =>
        s.type === "link" ? (
          <a key={i} href={s.value} target="_blank" rel="noopener noreferrer" style={{ color: "inherit", textDecoration: "underline", wordBreak: "break-all" }}>
            {s.value}
          </a>
        ) : (
          <React.Fragment key={i}>{s.value}</React.Fragment>
        ),
      )}
    </>
  );
}

const replyBtnStyle: React.CSSProperties = {
  minWidth: "28px", minHeight: "28px", padding: 0, borderRadius: "999px", fontSize: "14px", lineHeight: 1,
  border: "1px solid var(--border)", background: "var(--surface-alt)", color: "var(--text-secondary)", cursor: "pointer",
  alignSelf: "center", flex: "0 0 auto",
};

export default function MessageBubble({
  message, showAuthor, grouped, highlighted, onReply, onJumpToReply,
}: {
  message: Message;
  showAuthor: boolean;
  grouped: boolean;
  // Resaltado temporal al llegar navegando desde una cita (ver MessageList).
  highlighted?: boolean;
  // Sin esta prop, no se ofrece «Responder» (p. ej. charla de solo lectura).
  onReply?: (message: Message) => void;
  // Clic en la cita de ESTE mensaje (si la tiene) hacia su original.
  onJumpToReply?: (replyToId: number) => void;
}) {
  const mine = message.mine;
  const isHandoff = message.kind === "handoff";
  const autorNombre = mine ? "Vos" : message.author?.name ?? "Sistema";
  const replyTo = message.reply_to;

  const boton = onReply ? (
    <button
      type="button" className="lx-msg-reply-btn" aria-label={`Responder a ${autorNombre}`} style={replyBtnStyle}
      onClick={() => onReply(message)}
    >
      ↩
    </button>
  ) : null;

  return (
    <div
      data-message={message.id}
      className="lx-msg-row"
      style={{
        display: "flex", gap: "8px", alignItems: "flex-end",
        flexDirection: mine ? "row-reverse" : "row",
        marginTop: grouped ? "2px" : "10px",
      }}
    >
      {!mine ? (
        <div style={{ width: "28px", flex: "0 0 auto", visibility: showAuthor ? "visible" : "hidden" }}>
          <Avatar name={autorNombre} size="sm" />
        </div>
      ) : null}
      <div style={{ display: "flex", flexDirection: "column", maxWidth: "min(78%, 640px)", alignItems: mine ? "flex-end" : "flex-start" }}>
        {!mine && showAuthor ? (
          <span style={{ fontSize: "12px", color: "var(--text-secondary)", margin: "0 2px 2px" }}>{autorNombre}</span>
        ) : null}
        <div
          data-bubble="true"
          style={{
            padding: "8px 12px", borderRadius: "14px", whiteSpace: "pre-wrap", wordBreak: "break-word",
            fontSize: "14px", lineHeight: 1.5, display: "inline-flex", flexDirection: "column", gap: "2px",
            border: `1px solid ${highlighted ? "var(--primary, #4f8cff)" : isHandoff ? "rgba(210,153,34,0.6)" : "var(--border)"}`,
            background: isHandoff ? "rgba(210,153,34,0.12)" : mine ? "var(--primary-soft, rgba(79,140,255,0.14))" : "var(--surface-alt)",
            boxShadow: highlighted ? "0 0 0 2px var(--primary-soft, rgba(79,140,255,0.3))" : "none",
            transition: "box-shadow 200ms ease, border-color 200ms ease",
          }}
        >
          {isHandoff ? <span style={{ fontSize: "12px", fontWeight: 600, color: "var(--warning, #c89034)" }}>Derivado por el asistente</span> : null}
          {replyTo ? (
            <ReplyPreview
              authorName={replyTo.available ? replyTo.author_name : null}
              body={replyTo.available ? replyTo.body : null}
              available={replyTo.available}
              onClick={replyTo.available && onJumpToReply ? () => onJumpToReply(replyTo.id) : undefined}
            />
          ) : null}
          <span>
            <Cuerpo body={message.body} />
          </span>
          <span style={{ fontSize: "11px", color: "var(--text-secondary)", alignSelf: "flex-end" }}>{hora(message.created_at)}</span>
        </div>
      </div>
      {boton}
    </div>
  );
}
