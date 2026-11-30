// El historial de una charla: separa fecha, agrupa mensajes consecutivos y
// maneja el scroll como una app de chat real:
//   - al abrir, muestra lo último;
//   - al llegar un mensaje nuevo, si ya estabas al final te quedás al final;
//     si estabas leyendo arriba, no te mueve y te avisa con un botón;
//   - al pedir «Ver anteriores», conserva la posición visual (no salta);
//   - enviar un mensaje propio siempre baja al final (stickBottomToken).
// No toca la frecuencia del polling ni qué mensajes llegan: solo cómo se ven.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Message } from "./chatTypes";
import { buildChatItems } from "./chatGrouping";
import MessageBubble from "./MessageBubble";
import Button from "../ui/Button";
import { smallMutedStyle } from "../ui/pageStyles";

const small: React.CSSProperties = { minHeight: "32px", padding: "4px 12px", fontSize: "13px" };
// Debajo de esto (en px) se considera «estás al final».
const NEAR_BOTTOM_PX = 120;

// Cuánto dura el resalte de un mensaje al llegar navegando desde una cita.
const HIGHLIGHT_MS = 1600;
// Cuánto queda a la vista el aviso de «no está disponible».
const NOTICE_MS = 3000;

export default function MessageList({
  items, hasMore, loadingOlder, onLoadOlder, stickBottomToken, emptyLabel, canReply, onReplySelect,
}: {
  items: Message[];
  hasMore: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  stickBottomToken: number;
  emptyLabel: string;
  // Sin esto, ningún mensaje ofrece «Responder» (p. ej. charla de solo lectura).
  canReply?: boolean;
  onReplySelect?: (message: Message) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const prevFirstIdRef = useRef<number | null>(null);
  const prevLastIdRef = useRef<number | null>(null);
  const prevScrollHeightRef = useRef<number | null>(null);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const [highlightedId, setHighlightedId] = useState<number | null>(null);
  const [notice, setNotice] = useState("");
  const noticeTimerRef = useRef<number | undefined>(undefined);

  // Cambios en los mensajes: decide si hay que bajar, conservar la posición
  // (al insertar arriba) o avisar con el botón, sin saltos ni parpadeos.
  useLayoutEffect(() => {
    const el = containerRef.current;
    const firstId = items.length ? items[0].id : null;
    const lastId = items.length ? items[items.length - 1].id : null;
    const prevFirst = prevFirstIdRef.current;
    const prevLast = prevLastIdRef.current;

    if (el) {
      const prepended = prevFirst != null && firstId != null && firstId !== prevFirst && lastId === prevLast;
      const appended = prevLast != null && lastId != null && lastId !== prevLast;
      const inicial = prevFirst == null && prevLast == null && lastId != null;

      if (prepended && prevScrollHeightRef.current != null) {
        el.scrollTop += el.scrollHeight - prevScrollHeightRef.current;
      } else if (appended) {
        if (nearBottomRef.current) {
          el.scrollTop = el.scrollHeight;
          setHasNewBelow(false);
        } else {
          setHasNewBelow(true);
        }
      } else if (inicial) {
        el.scrollTop = el.scrollHeight;
      }
      prevScrollHeightRef.current = el.scrollHeight;
    }
    prevFirstIdRef.current = firstId;
    prevLastIdRef.current = lastId;
  }, [items]);

  // El que llama pide bajar al final sin condiciones (al abrir la charla, al
  // enviar un mensaje propio).
  useEffect(() => {
    if (stickBottomToken === 0) return;
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    nearBottomRef.current = true;
    setHasNewBelow(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stickBottomToken]);

  const onScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const distancia = el.scrollHeight - el.scrollTop - el.clientHeight;
    nearBottomRef.current = distancia < NEAR_BOTTOM_PX;
    if (nearBottomRef.current) setHasNewBelow(false);
  };

  const bajarAlFinal = () => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    nearBottomRef.current = true;
    setHasNewBelow(false);
  };

  // Clic en la cita de un mensaje: si el original está en lo cargado, se ve
  // y se resalta un instante; si no (está más atrás de lo que se trajo),
  // avisa en vez de no hacer nada — todavía no hay «around» para traerlo.
  const jumpToMessage = (id: number) => {
    const existe = items.some((m) => m.id === id);
    if (!existe) {
      window.clearTimeout(noticeTimerRef.current);
      setNotice("Ese mensaje todavía no está disponible en lo que tenés cargado.");
      noticeTimerRef.current = window.setTimeout(() => setNotice(""), NOTICE_MS);
      return;
    }
    const el = containerRef.current?.querySelector(`[data-message="${id}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedId(id);
    window.setTimeout(() => setHighlightedId((cur) => (cur === id ? null : cur)), HIGHLIGHT_MS);
  };

  const chatItems = buildChatItems(items);

  return (
    <div style={{ position: "relative", flex: 1, minHeight: 0, display: "flex" }}>
      <div
        ref={containerRef}
        onScroll={onScroll}
        style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", padding: "12px 16px" }}
      >
        {hasMore ? (
          <Button variant="ghost" style={{ ...small, alignSelf: "center", marginBottom: "8px" }} disabled={loadingOlder} onClick={onLoadOlder}>
            {loadingOlder ? "Cargando…" : "Ver anteriores"}
          </Button>
        ) : null}
        {!chatItems.length ? <div style={{ ...smallMutedStyle, margin: "auto" }}>{emptyLabel}</div> : null}
        {chatItems.map((it) =>
          it.type === "separator" ? (
            <div key={it.key} style={{ alignSelf: "center", margin: "14px 0 8px", fontSize: "12px", color: "var(--text-secondary)", background: "var(--surface-alt)", border: "1px solid var(--border)", borderRadius: "999px", padding: "3px 12px" }}>
              {it.label}
            </div>
          ) : (
            <MessageBubble
              key={it.key} message={it.message} showAuthor={it.showAuthor} grouped={it.grouped}
              highlighted={highlightedId === it.message.id}
              onReply={canReply && onReplySelect ? onReplySelect : undefined}
              onJumpToReply={jumpToMessage}
            />
          ),
        )}
      </div>
      {hasNewBelow ? (
        <Button
          style={{ ...small, position: "absolute", bottom: "12px", right: "16px", borderRadius: "999px", boxShadow: "var(--shadow)" }}
          onClick={bajarAlFinal}
        >
          Nuevos mensajes ↓
        </Button>
      ) : null}
      {notice ? (
        <div role="status" style={{
          position: "absolute", top: "8px", left: "50%", transform: "translateX(-50%)",
          background: "var(--surface-alt)", border: "1px solid var(--border)", borderRadius: "999px",
          padding: "4px 14px", fontSize: "12px", color: "var(--text-secondary)", boxShadow: "var(--shadow)",
        }}>
          {notice}
        </div>
      ) : null}
    </div>
  );
}
