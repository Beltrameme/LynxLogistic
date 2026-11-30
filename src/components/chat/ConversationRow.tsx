// Una fila de la lista de conversaciones: avatar, nombre, metadata (tipo y
// asignación, solo para el equipo), último mensaje con su autor y hora, y el
// contador de no leídos. Mismo contenido que ya existía en MensajesPage.tsx,
// solo reorganizado con avatar y mejor jerarquía visual.
import React from "react";
import type { Conversation } from "./chatTypes";
import { asignadaLabel, hora, kindLabel } from "./chatFormat";
import Avatar from "./Avatar";
import OnlineDot from "./OnlineDot";
import { smallMutedStyle } from "../ui/pageStyles";

const ellipsis: React.CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const unreadBadge: React.CSSProperties = {
  minWidth: "20px", height: "20px", borderRadius: "999px", padding: "0 6px", boxSizing: "border-box",
  background: "var(--primary, #4f8cff)", color: "#fff", fontSize: "12px", fontWeight: 700,
  display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "0 0 auto",
};
const rowStyle = (selected: boolean): React.CSSProperties => ({
  display: "flex", gap: "10px", alignItems: "flex-start", padding: "10px 12px", borderRadius: "12px", cursor: "pointer",
  border: `1px solid ${selected ? "var(--primary, #4f8cff)" : "transparent"}`,
  background: selected ? "var(--primary-soft, rgba(79,140,255,0.12))" : "transparent",
  textAlign: "left", font: "inherit", color: "var(--text-primary)", width: "100%",
});

export default function ConversationRow({ conversation: c, selected, seller, onClick }: {
  conversation: Conversation; selected: boolean; seller: boolean; onClick: () => void;
}) {
  const titulo = c.title || kindLabel(c.kind);
  return (
    <button type="button" style={rowStyle(selected)} onClick={onClick} data-conversation={c.id}>
      <Avatar name={titulo} size="md" />
      <div style={{ display: "flex", flexDirection: "column", gap: "2px", flex: 1, minWidth: 0 }}>
        <span style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          {c.kind === "direct" ? <OnlineDot on={!!c.other?.online} /> : null}
          <strong style={{ ...ellipsis, flex: 1, fontSize: "14px" }}>{titulo}</strong>
          {c.unread > 0 ? <span style={unreadBadge} aria-label={`${c.unread} sin leer`}>{c.unread}</span> : null}
        </span>
        {seller ? null : (
          <span style={{ ...smallMutedStyle, ...ellipsis }}>{[kindLabel(c.kind), asignadaLabel(c)].filter(Boolean).join(" · ")}</span>
        )}
        {c.last_message ? (
          <span style={{ ...ellipsis, fontSize: "13px", color: "var(--text-secondary)" }}>
            {c.last_message.author_name ? `${c.last_message.author_name}: ` : ""}{c.last_message.body} · {hora(c.last_message.created_at)}
          </span>
        ) : <span style={smallMutedStyle}>Sin mensajes</span>}
      </div>
    </button>
  );
}
