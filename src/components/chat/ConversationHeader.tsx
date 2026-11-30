// Encabezado de la charla abierta: avatar, nombre y tipo de conversación.
// Recordar que las charlas de chofer y de tienda son grupales (del lado del
// equipo interno): el nombre que se ve es el del chofer o la tienda, pero
// puede escribir cualquiera del equipo autorizado, y por eso el cuerpo
// muestra el autor de cada mensaje recibido.
import React from "react";
import type { ConversationKind } from "./chatTypes";
import Avatar from "./Avatar";

const KIND_TEXT: Record<ConversationKind, string> = {
  driver: "Chofer · charla del equipo", store: "Tienda · charla del equipo", direct: "De a uno",
};

export default function ConversationHeader({ title, kind, online }: { title: string | null; kind: ConversationKind; online: boolean | null }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: "10px", padding: "12px 16px", borderBottom: "1px solid var(--border)", flex: "0 0 auto" }}>
      <Avatar name={title} size="md" />
      <div style={{ minWidth: 0 }}>
        <h3 style={{ margin: 0, fontSize: "16px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title || KIND_TEXT[kind]}</h3>
        <span style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
          {KIND_TEXT[kind]}{kind === "direct" && online ? " · en línea" : ""}
        </span>
      </div>
    </div>
  );
}
