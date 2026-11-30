// Panel izquierdo: buscador, «Nueva charla», los filtros (Mis chats/Todos/Sin
// respuesta y por tipo) y la lista de conversaciones, con scroll propio.
// Mismo comportamiento y mismos textos que ya existían en MensajesPage.tsx.
import React from "react";
import type { Conversation, Inbox } from "./chatTypes";
import ConversationRow from "./ConversationRow";
import Button from "../ui/Button";
import { smallMutedStyle } from "../ui/pageStyles";

export type Tipo = "todo" | Conversation["kind"];
export type Alcance = "mis" | "todos" | "sin";
export const TIPOS: { key: Tipo; label: string }[] = [
  { key: "todo", label: "Todo" },
  { key: "direct", label: "Personas" },
  { key: "driver", label: "Choferes" },
  { key: "store", label: "Tiendas" },
];
export const ALCANCES: { key: Alcance; label: string }[] = [
  { key: "mis", label: "Mis chats" },
  { key: "todos", label: "Todos" },
  { key: "sin", label: "Sin respuesta" },
];

const small: React.CSSProperties = { minHeight: "36px", padding: "6px 12px", fontSize: "13px" };
const fieldStyle: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", borderRadius: "12px", border: "1px solid var(--border)",
  background: "var(--surface-alt)", color: "var(--text-primary)", padding: "8px 10px", font: "inherit", fontSize: "14px",
};
const chipStyle = (active: boolean): React.CSSProperties => ({
  font: "inherit", minHeight: "30px", padding: "4px 10px", borderRadius: "999px", fontSize: "13px", cursor: "pointer",
  border: `1px solid ${active ? "var(--primary, #4f8cff)" : "var(--border)"}`,
  background: active ? "var(--primary-soft, rgba(79,140,255,0.12))" : "transparent", color: "var(--text-primary)",
});

export default function ConversationList({
  seller, filtro, setFiltro, tipos, tipo, setTipo, isTeam, alcance, setAlcance,
  inboxData, inboxError, conversations, visibles, openId, onOpen, onNueva,
}: {
  seller: boolean;
  filtro: string; setFiltro: (v: string) => void;
  tipos: { key: Tipo; label: string }[]; tipo: Tipo; setTipo: (t: Tipo) => void;
  isTeam: boolean;
  alcance: Alcance; setAlcance: (a: Alcance) => void;
  inboxData: Inbox | null; inboxError: string | null;
  conversations: Conversation[]; visibles: Conversation[];
  openId: number | null; onOpen: (id: number) => void; onNueva: () => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <div style={{ padding: "12px 12px 8px", display: "flex", flexDirection: "column", gap: "8px", flex: "0 0 auto" }}>
        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          <input aria-label="Buscar charla" style={{ ...fieldStyle, flex: 1 }} placeholder="Buscar" value={filtro} onChange={(e) => setFiltro(e.target.value)} />
          {inboxData && !seller ? <Button style={small} onClick={onNueva}>Nueva charla</Button> : null}
        </div>
        {isTeam && !seller ? (
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {ALCANCES.map((x) => (
              <button type="button" key={x.key} style={chipStyle(alcance === x.key)} aria-pressed={alcance === x.key} onClick={() => setAlcance(x.key)}>{x.label}</button>
            ))}
          </div>
        ) : null}
        {tipos.length > 2 ? (
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {tipos.map((x) => (
              <button type="button" key={x.key} style={chipStyle(tipo === x.key)} aria-pressed={tipo === x.key} onClick={() => setTipo(x.key)}>{x.label}</button>
            ))}
          </div>
        ) : null}
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "0 8px 12px", display: "flex", flexDirection: "column", gap: "4px" }}>
        {inboxError && !inboxData ? <div role="alert" style={{ fontSize: "13px", color: "var(--danger, #d1242f)", padding: "0 4px" }}>{inboxError}</div> : null}
        {!inboxData && !inboxError ? <div style={{ ...smallMutedStyle, padding: "0 4px" }}>Cargando…</div> : null}
        {inboxData && !conversations.length ? (
          <div style={{ ...smallMutedStyle, padding: "0 4px" }}>
            {seller
              ? "No tenés tiendas asignadas. Si te falta alguna, pedíselo a Lynx."
              : `Todavía no hay charlas. Tocá «Nueva charla» para escribirle a alguien del equipo${isTeam ? ", a un chofer o a una tienda" : ""}.`}
          </div>
        ) : null}
        {inboxData && conversations.length && !visibles.length ? (
          <div style={{ ...smallMutedStyle, padding: "0 4px" }}>
            {alcance === "sin" && isTeam && !filtro.trim() ? "Nada espera respuesta." : "Ninguna charla coincide con el filtro."}
          </div>
        ) : null}
        {visibles.map((c) => (
          <ConversationRow key={c.id} conversation={c} selected={c.id === openId} seller={seller} onClick={() => onOpen(c.id)} />
        ))}
      </div>
    </div>
  );
}
