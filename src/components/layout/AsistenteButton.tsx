// Botón ✦ de la barra superior del panel: el asistente de ayuda de los
// usuarios internos. Responde dudas de cómo usar cada módulo con los
// instructivos (Sistema › Asistente, solapa «Usuarios internos»). Cuando no
// tiene la respuesta, ofrece escribirle por Mensajes a un Administrador Total:
// se abre la charla de a uno con la pregunta y lo que respondió.
//
// API: GET /v2/assistant/status · GET /v2/assistant/conversations/latest ·
// POST /v2/assistant/messages · POST /v2/chat/handoff/interno.
//
// El panel va en un portal al body, como el de FeedbackButton: la barra lleva
// backdrop-filter y eso encerraría cualquier position: fixed de adentro.

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import Button from "../ui/Button";
import { useAuth } from "../../context/AuthContext";
import { authFetch } from "../../lib/authFetch";

export type Persona = { id: number; name: string; online?: boolean };
export type Mensaje = { id: number | string; role: "user" | "assistant"; content: string; escalated?: boolean; derivar_a?: Persona[] };
type Estado = { enabled: boolean; daily_limit: number; remaining_today: number; derivar_a?: Persona[] };

const MAX_PREGUNTA = 1000;

const panelStyle: React.CSSProperties = {
  position: "fixed", top: 0, right: 0, bottom: 0, zIndex: 1000, width: "min(440px, 100%)",
  background: "var(--background)", color: "var(--text-primary)", borderLeft: "1px solid var(--border)",
  boxShadow: "-12px 0 40px rgba(0,0,0,0.35)", display: "flex", flexDirection: "column",
};
const headStyle: React.CSSProperties = {
  display: "flex", alignItems: "center", gap: "8px", padding: "14px 16px", borderBottom: "1px solid var(--border)",
};
const listStyle: React.CSSProperties = { flex: 1, overflowY: "auto", padding: "14px 16px", display: "flex", flexDirection: "column", gap: "10px" };
const burbuja = (mia: boolean): React.CSSProperties => ({
  alignSelf: mia ? "flex-end" : "flex-start", maxWidth: "88%", padding: "9px 12px", borderRadius: "14px",
  background: mia ? "var(--primary-soft, rgba(79,140,255,0.14))" : "var(--surface-alt)", border: "1px solid var(--border)",
  fontSize: "14px", lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word",
});
const footStyle: React.CSSProperties = { borderTop: "1px solid var(--border)", padding: "12px 16px", display: "flex", flexDirection: "column", gap: "8px" };
const textareaStyle: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", minHeight: "64px", maxHeight: "160px", resize: "vertical", borderRadius: "12px",
  border: "1px solid var(--border)", background: "var(--surface-alt)", color: "var(--text-primary)", padding: "8px 10px",
  font: "inherit", fontSize: "14px", lineHeight: 1.45,
};
const muted: React.CSSProperties = { fontSize: "12px", color: "var(--text-secondary)" };
const small: React.CSSProperties = { minHeight: "34px", padding: "5px 12px", fontSize: "13px" };
const personaBtn: React.CSSProperties = {
  display: "inline-flex", alignItems: "center", gap: "6px", padding: "6px 10px", borderRadius: "999px", cursor: "pointer",
  border: "1px solid var(--border)", background: "transparent", color: "var(--text-primary)", font: "inherit", fontSize: "13px",
};
const linkBtn: React.CSSProperties = {
  background: "transparent", border: "none", padding: 0, cursor: "pointer", font: "inherit", fontSize: "12px",
  color: "var(--text-secondary)", textDecoration: "underline",
};
const punto = (online?: boolean): React.CSSProperties => ({
  width: "8px", height: "8px", borderRadius: "50%", background: online ? "var(--success, #2ea043)" : "var(--border)",
});
const defaultButtonStyle: React.CSSProperties = {
  width: "46px", height: "46px", borderRadius: "16px", border: "1px solid var(--border)", background: "var(--surface-alt)",
  color: "var(--text-primary)", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer", fontSize: "18px",
};

async function leer(res: Response) {
  return (await res.json().catch(() => ({}))) ?? {};
}
const errorDe = (e: any, fallback: string) => (e instanceof TypeError ? "Sin conexión con el servidor." : e?.message || fallback);

export default function AsistenteButton({ buttonStyle }: { buttonStyle?: React.CSSProperties }) {
  const { token } = useAuth() as { token: string | null };
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [estado, setEstado] = useState<Estado | null>(null);
  const [mensajes, setMensajes] = useState<Mensaje[]>([]);
  const [convId, setConvId] = useState<number | null>(null);
  const [texto, setTexto] = useState("");
  const [cargando, setCargando] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [derivando, setDerivando] = useState<string | null>(null);
  const [error, setError] = useState("");
  // Respuestas que no derivaron pero la persona igual quiere consultar («¿No te sirvió?»).
  const [abiertas, setAbiertas] = useState<Set<Mensaje["id"]>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const cargar = useCallback(async () => {
    setCargando(true);
    setError("");
    try {
      const [rs, rl] = await Promise.all([
        authFetch("/v2/assistant/status", { token }),
        authFetch("/v2/assistant/conversations/latest", { token }),
      ]);
      const [bs, bl] = await Promise.all([leer(rs), leer(rl)]);
      if (!rs.ok || !bs.ok) throw new Error(bs.error || "No se pudo abrir el asistente");
      setEstado(bs);
      if (rl.ok && bl.ok && bl.conversation) {
        setConvId(bl.conversation.id);
        setMensajes(bl.conversation.messages ?? []);
      }
    } catch (e: any) {
      setError(errorDe(e, "No se pudo abrir el asistente"));
    } finally {
      setCargando(false);
    }
  }, [token]);

  useEffect(() => { if (open) cargar(); }, [open, cargar]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [mensajes, open]);
  useEffect(() => { if (open && !cargando) inputRef.current?.focus(); }, [open, cargando]);

  const enviar = async () => {
    const pregunta = texto.trim();
    if (!pregunta || enviando) return;
    setEnviando(true);
    setError("");
    const local: Mensaje = { id: `local-${Date.now()}`, role: "user", content: pregunta };
    setMensajes((ms) => [...ms, local]);
    setTexto("");
    try {
      const res = await authFetch("/v2/assistant/messages", {
        token, json: true, method: "POST", body: JSON.stringify({ message: pregunta, ...(convId ? { conversation_id: convId } : {}) }),
      });
      const body = await leer(res);
      if (!res.ok || !body.ok) throw new Error(body.error || "No se pudo preguntar");
      setConvId(body.conversation_id);
      setMensajes((ms) => [...ms, { ...body.message, derivar_a: body.derivar_a }]);
      setEstado((e) => (e ? { ...e, remaining_today: body.remaining_today } : e));
    } catch (e: any) {
      // La pregunta vuelve al cuadro para reintentar.
      setMensajes((ms) => ms.filter((m) => m.id !== local.id));
      setTexto(pregunta);
      setError(errorDe(e, "No se pudo preguntar"));
    } finally {
      setEnviando(false);
    }
  };

  const derivar = async (m: Mensaje, p: Persona) => {
    setDerivando(`${m.id}:${p.id}`);
    setError("");
    try {
      const res = await authFetch("/v2/chat/handoff/interno", {
        token, json: true, method: "POST", body: JSON.stringify({ assistant_message_id: m.id, user_id: p.id }),
      });
      const body = await leer(res);
      if (!res.ok || !body.ok) throw new Error(body.error || "No se pudo abrir la charla");
      setOpen(false);
      navigate(`/admin/mensajes?c=${body.conversation_id}`);
    } catch (e: any) {
      setError(errorDe(e, "No se pudo abrir la charla"));
    } finally {
      setDerivando(null);
    }
  };

  const nueva = () => { setConvId(null); setMensajes([]); setAbiertas(new Set()); setError(""); inputRef.current?.focus(); };

  const sinRespuesta = estado && !estado.enabled;
  const agotado = estado ? estado.remaining_today <= 0 : false;

  return (
    <>
      <button type="button" style={{ ...defaultButtonStyle, ...buttonStyle }} onClick={() => setOpen(true)}
        title="Asistente: preguntá cómo se usa el panel" aria-label="Asistente">
        ✦
      </button>
      {open ? createPortal(
        <div role="dialog" aria-modal="false" aria-label="Asistente de Lynx" style={panelStyle}>
          <div style={headStyle}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 800, fontSize: "16px" }}>Asistente de Lynx</div>
              <div style={muted}>Preguntá cómo se usa cualquier módulo del panel o de la app.</div>
            </div>
            <Button variant="ghost" style={small} onClick={nueva} disabled={enviando || !mensajes.length}>Nueva charla</Button>
            <Button variant="ghost" style={small} onClick={() => setOpen(false)} aria-label="Cerrar">✕</Button>
          </div>

          <div ref={listRef} style={listStyle}>
            {cargando ? <div style={muted}>Cargando…</div> : null}
            {!cargando && sinRespuesta ? <div style={muted}>El asistente todavía no está configurado en este servidor.</div> : null}
            {!cargando && !sinRespuesta && !mensajes.length ? (
              <div style={muted}>
                Por ejemplo: «¿Cómo cierro una colecta con diferencia?», «¿Dónde configuro las franjas de Turbo?» o «¿Cómo reubico
                un paquete en otra estantería?». No ve datos: explica dónde y cómo se hace cada cosa.
              </div>
            ) : null}
            {mensajes.map((m) => {
              // Siempre se puede consultar: si el asistente derivó, los botones ya están a la vista;
              // si no, detrás de «¿No te sirvió?» (no siempre marca la derivación aunque mande a alguien).
              const ofrecer = m.role === "assistant" && (m.escalated || abiertas.has(m.id));
              const personas = ofrecer ? (m.derivar_a ?? estado?.derivar_a ?? []) : [];
              const real = typeof m.id === "number";
              return (
                <React.Fragment key={m.id}>
                  <div style={burbuja(m.role === "user")} data-role={m.role}>{m.content}</div>
                  {m.role === "assistant" && !ofrecer && real ? (
                    <button type="button" style={{ ...linkBtn, alignSelf: "flex-start" }}
                      onClick={() => setAbiertas((a) => new Set(a).add(m.id))}>
                      ¿No te sirvió? Consultalo con un Administrador Total
                    </button>
                  ) : null}
                  {ofrecer && real ? (
                    <div style={{ alignSelf: "flex-start", display: "flex", flexDirection: "column", gap: "6px", maxWidth: "88%" }}>
                      <span style={muted}>
                        {personas.length ? "Escribile a un Administrador Total. Le llega tu pregunta y esta respuesta:" : "No hay a quién derivar: no hay Administradores Totales activos."}
                      </span>
                      <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                        {personas.map((p) => (
                          <button key={p.id} type="button" style={personaBtn} disabled={!!derivando} onClick={() => derivar(m, p)}
                            title={p.online ? "En línea" : "Desconectado"}>
                            <span style={punto(p.online)} aria-hidden="true" />
                            {derivando === `${m.id}:${p.id}` ? "Abriendo…" : p.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </React.Fragment>
              );
            })}
            {enviando ? <div style={{ ...burbuja(false), opacity: 0.7 }}>Pensando…</div> : null}
          </div>

          <div style={footStyle}>
            {error ? <div role="alert" style={{ fontSize: "13px", color: "var(--danger, #d1242f)" }}>{error}</div> : null}
            <textarea ref={inputRef} aria-label="Tu pregunta" style={textareaStyle} placeholder="Escribí tu pregunta" value={texto}
              maxLength={MAX_PREGUNTA} disabled={!!sinRespuesta || agotado}
              onChange={(e) => setTexto(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); enviar(); } }} />
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span style={{ ...muted, flex: 1 }}>
                {estado ? (agotado ? `Llegaste al límite de ${estado.daily_limit} preguntas por hoy.` : `Te quedan ${estado.remaining_today} preguntas hoy.`) : ""}
              </span>
              <Button style={small} onClick={enviar} disabled={!texto.trim() || enviando || !!sinRespuesta || agotado}>
                {enviando ? "Enviando…" : "Preguntar"}
              </Button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </>
  );
}
