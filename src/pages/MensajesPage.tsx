// Operación → Mensajes: el chat interno desde el panel. A la izquierda las
// charlas que el usuario puede ver; a la derecha la charla abierta. Lo ve
// cualquier ADMIN; los chats de choferes y tiendas los atiende el equipo
// interno que arma el Administrador Total (Sistema › Chat interno), y el
// servidor lo valida todo. La misma pantalla es «Mensajes» en el panel del
// seller (area="seller"): el chat de cada tienda suya, sin «Nueva charla». Los mensajes «handoff» los deja el asistente de la app del chofer cuando
// un chofer pide hablar con una persona.
// Para el equipo interno, la bandeja se filtra en Mis chats (lo asignado a
// uno, lo que no tiene a nadie y donde ya escribió), Todos y Sin respuesta.
// Las asignaciones se cargan en Sistema › Chat interno › Asignaciones.
// API: /v2/chat (server/current/chat/chat.js).
//
// Presentación tipo WhatsApp Web (Hito 1, solo frontend): el layout, los
// avatares, la agrupación de mensajes y el campo de escritura viven en
// componentes de src/components/chat/*; esta pantalla sigue siendo la única
// dueña de los datos (polling, filtros, qué charla está abierta).
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { smallMutedStyle } from "../components/ui/pageStyles";
import { useAuth } from "../context/AuthContext";
import { usePolledJson } from "../hooks/usePolledJson";
import { requestJson } from "../lib/requestJson";
import { useFullBleedPage } from "../Layouts/fullBleedPage";

import type { Conversation, ConversationPage, Inbox, Message } from "../components/chat/chatTypes";
import { kindLabel } from "../components/chat/chatFormat";
import ConversationList, { Alcance, Tipo, TIPOS } from "../components/chat/ConversationList";
import ConversationHeader from "../components/chat/ConversationHeader";
import MessageList from "../components/chat/MessageList";
import MessageInput from "../components/chat/MessageInput";
import NuevaCharla from "../components/chat/NuevaCharla";

export type { ConversationKind, Conversation, Inbox, Message } from "../components/chat/chatTypes";
export { hora, kindLabel } from "../components/chat/chatFormat";

const MAX_MENSAJE = 2000;

// Junta mensajes de varias páginas: sin repetidos y en orden.
//
// Citas: una página vieja (p. ej. «Ver anteriores», que nunca se vuelve a
// pedir sola) puede quedar con reply_to.available=true de cuando se trajo,
// aunque el original ya haya vencido después — no hay forma de refrescarla
// sin pedirla de nuevo, y eso no es lo que resuelve esta función. Lo que SÍ
// garantiza, para no convertir esa limitación en una exposición nueva: si
// CUALQUIER fuente (vieja o nueva, en cualquier orden) ya dice available:
// false para un mensaje, esa respuesta nunca vuelve a mostrarse disponible
// acá, ni por casualidad de qué lista se procesó al final. Lo ya mostrado
// legítimamente sigue en memoria (no se oculta retroactivamente); lo que no
// deja pasar es que una copia vieja "gane" sobre un no-disponible más fresco.
export function mergeMessages(...lists: Message[][]): Message[] {
  const byId = new Map<number, Message>();
  for (const list of lists) {
    for (const m of list) {
      const previo = byId.get(m.id);
      const yaNoDisponible = previo?.reply_to != null && previo.reply_to.available === false;
      byId.set(m.id, yaNoDisponible && m.reply_to?.available !== false ? { ...m, reply_to: previo!.reply_to } : m);
    }
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

const mensaje = (e: any, fallback: string) => (e instanceof TypeError ? "Sin conexión con el servidor." : e?.message || fallback);

type Req = (path: string, init?: { method?: string; body?: unknown }) => Promise<any>;

export default function MensajesPage({ area = "admin" }: { area?: "admin" | "seller" }) {
  useFullBleedPage();
  const seller = area === "seller";
  const { token } = useAuth() as { token: string | null };
  const req: Req = useCallback((path: string, init?: { method?: string; body?: unknown }) => requestJson(path, { token, ...init }), [token]);

  const inbox = usePolledJson<Inbox>("/v2/chat/inbox", 15_000, token, (j) => ({
    conversations: j.conversations ?? [], is_team: !!j.is_team, unread_total: j.unread_total ?? 0,
  }));
  const [openId, setOpenId] = useState<number | null>(null);
  // ?c=<id> abre esa charla (lo usa el asistente al derivar a un Administrador Total).
  const [searchParams] = useSearchParams();
  const pedida = Number(searchParams.get("c"));
  useEffect(() => {
    if (Number.isSafeInteger(pedida) && pedida > 0) setOpenId(pedida);
  }, [pedida]);
  const [filtro, setFiltro] = useState("");
  const [tipo, setTipo] = useState<Tipo>("todo");
  const [alcance, setAlcance] = useState<Alcance>("mis");
  const [nueva, setNueva] = useState(false);

  const conversations = useMemo(() => inbox.data?.conversations ?? [], [inbox.data]);
  const isTeam = !!inbox.data?.is_team;
  const visibles = useMemo(() => {
    const t = filtro.trim().toLowerCase();
    return conversations.filter((c) => (tipo === "todo" || c.kind === tipo)
      && (!isTeam || alcance === "todos" || (alcance === "mis" ? c.mine !== false : !!c.awaiting_reply))
      && (!t || `${c.title ?? ""} ${kindLabel(c.kind)}`.toLowerCase().includes(t)));
  }, [conversations, filtro, tipo, alcance, isTeam]);

  const abrir = (id: number) => { setOpenId(id); setNueva(false); };
  // Los chips de tipo: Choferes y Tiendas solo para el equipo interno (o si ya
  // tiene alguna de ese tipo). El seller solo tiene tiendas: sin chips.
  const tipos = seller ? [] : TIPOS.filter((x) => x.key === "todo" || x.key === "direct" || isTeam || conversations.some((c) => c.kind === x.key));

  const abierta = conversations.find((c) => c.id === openId) ?? null;

  return (
    <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
      <div style={{ width: "340px", minWidth: "280px", maxWidth: "380px", flex: "0 0 auto", borderRight: "1px solid var(--border)", minHeight: 0 }}>
        <ConversationList
          seller={seller} filtro={filtro} setFiltro={setFiltro} tipos={tipos} tipo={tipo} setTipo={setTipo}
          isTeam={isTeam} alcance={alcance} setAlcance={setAlcance}
          inboxData={inbox.data} inboxError={inbox.error} conversations={conversations} visibles={visibles}
          openId={openId} onOpen={abrir} onNueva={() => { setNueva(true); setOpenId(null); }}
        />
      </div>

      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", minHeight: 0 }}>
        {nueva && inbox.data && !seller ? (
          <NuevaCharla req={req} isTeam={isTeam} onOpen={(id) => { abrir(id); inbox.reload(); }} onCancel={() => setNueva(false)} />
        ) : openId != null ? (
          <Charla key={openId} id={openId} token={token} req={req} onActivity={inbox.reload}
            newestKnown={abierta?.last_message?.id ?? 0}
            online={abierta?.other?.online ?? null} />
        ) : (
          <div style={{ ...smallMutedStyle, fontSize: "14px", margin: "auto", padding: "40px 0", textAlign: "center" }}>
            {seller
              ? "Tu chat con el equipo de Lynx: uno por cada tienda tuya. Te avisamos cuando te contestan."
              : "Elegí una charla de la lista."}
          </div>
        )}
      </div>
    </div>
  );
}

function Charla({ id, token, req, onActivity, newestKnown, online = null }: {
  id: number; token: string | null; req: Req; onActivity: () => void; newestKnown: number; online?: boolean | null;
}) {
  // La última página se refresca sola; las anteriores («Ver anteriores») quedan guardadas aparte.
  const latest = usePolledJson<ConversationPage>(`/v2/chat/conversations/${id}/messages`, 5_000, token, (j) => j);
  const [older, setOlder] = useState<Message[]>([]);
  const [olderMore, setOlderMore] = useState<boolean | null>(null);
  const [sent, setSent] = useState<Message[]>([]);
  const [texto, setTexto] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<null | "send" | "older">(null);
  const [stickBottomToken, setStickBottomToken] = useState(0);
  // El mensaje elegido con «Responder» (null: no se está respondiendo
  // nada). Vive aparte de `texto` a propósito: elegirlo o cancelarlo nunca
  // toca lo que ya se estuviera escribiendo.
  const [replyDraft, setReplyDraft] = useState<Message | null>(null);
  const leidoHasta = useRef(0);

  const page = latest.data;
  const msgs = useMemo(() => mergeMessages(older, page?.messages ?? [], sent), [older, page, sent]);
  const hasMore = olderMore ?? page?.has_more ?? false;
  const conv = page?.conversation;
  const lastId = msgs.length ? msgs[msgs.length - 1].id : 0;

  // Si la bandeja ya vio un mensaje más nuevo que los que muestra la charla,
  // la charla se pide ya (si no, la lista mostraba «sin leer» hasta 5 s).
  const { reload } = latest;
  useEffect(() => {
    if (page && newestKnown > lastId) reload();
  }, [newestKnown, lastId, page, reload]);

  // Marcar leído hasta el último que llegó.
  useEffect(() => {
    if (!lastId || lastId <= leidoHasta.current) return;
    leidoHasta.current = lastId;
    req(`/v2/chat/conversations/${id}/read`, { method: "POST", body: { message_id: lastId } }).then(onActivity).catch(() => {});
  }, [id, lastId, req, onActivity]);

  const cargarAnteriores = async () => {
    if (!msgs.length) return;
    setBusy("older");
    try {
      const j = await req(`/v2/chat/conversations/${id}/messages?before=${msgs[0].id}`);
      setOlder((o) => mergeMessages(j.messages ?? [], o));
      setOlderMore(!!j.has_more);
    } catch (e) {
      setError(mensaje(e, "No se pudieron cargar los mensajes anteriores"));
    } finally {
      setBusy(null);
    }
  };

  const enviar = async () => {
    const body = texto.trim();
    if (!body || busy) return;
    setBusy("send");
    setError("");
    try {
      // reply_to_message_id solo viaja si hay una cita elegida; el cuerpo y
      // el autor citados los arma siempre el server (nunca se construyen ni
      // se guardan acá): lo que venga en j.message.reply_to es lo que se usa.
      const j = await req(`/v2/chat/conversations/${id}/messages`, { method: "POST", body: { body, reply_to_message_id: replyDraft?.id } });
      setSent((s) => [...s, { ...j.message, author: null }]);
      setTexto("");
      setReplyDraft(null); // solo se limpia con un envío exitoso
      setStickBottomToken((t) => t + 1); // un mensaje propio siempre baja al final
      onActivity();
      latest.reload();
    } catch (e: any) {
      // El texto y la cita elegida se conservan ante cualquier error (incluido
      // BAD_REPLY: el mensaje citado dejó de estar disponible mientras se
      // escribía) — el usuario decide si cancela la cita o reintenta.
      setError(e?.code === "BAD_REPLY" ? "Ya no se puede responder a ese mensaje. Podés cancelar la cita y enviar el texto solo." : mensaje(e, "No se pudo enviar el mensaje"));
    } finally {
      setBusy(null);
    }
  };

  if (!page) {
    return (
      <div style={{ margin: "auto", padding: "40px 0" }}>
        {latest.error
          ? <div role="alert" style={{ fontSize: "14px", color: "var(--danger, #d1242f)" }}>{latest.error}</div>
          : <div style={smallMutedStyle}>Cargando…</div>}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <ConversationHeader title={conv?.title ?? null} kind={(conv?.kind as Conversation["kind"]) ?? "direct"} online={online} />

      <MessageList
        items={msgs} hasMore={hasMore} loadingOlder={busy === "older"} onLoadOlder={cargarAnteriores}
        stickBottomToken={stickBottomToken} emptyLabel="Todavía no hay mensajes."
        canReply={page.conversation.can_write} onReplySelect={setReplyDraft}
      />

      <div style={{ padding: "10px 16px", borderTop: "1px solid var(--border)", flex: "0 0 auto" }}>
        {page.conversation.can_write ? (
          <MessageInput
            value={texto} onChange={setTexto} onSend={enviar} busy={busy === "send"} maxLength={MAX_MENSAJE}
            replyingTo={replyDraft ? { id: replyDraft.id, authorName: replyDraft.mine ? "Vos" : replyDraft.author?.name ?? "Sistema", body: replyDraft.body } : null}
            onCancelReply={() => setReplyDraft(null)}
          />
        ) : (
          <div style={smallMutedStyle}>En esta charla no podés escribir.</div>
        )}
        {error ? <div role="alert" style={{ fontSize: "13px", color: "var(--danger, #d1242f)", marginTop: "6px" }}>{error}</div> : null}
      </div>
    </div>
  );
}
