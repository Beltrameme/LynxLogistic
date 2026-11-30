// Sistema → Asistente: lo que sabe el asistente de ayuda, en dos solapas: el
// de la app del chofer y el de los usuarios internos (panel y app del picker).
// Cada uno con su material, su borrador y sus versiones. En la de internos,
// además, a quién deriva cuando no sabe (Administradores Totales). Se edita
// en un borrador, se prueba con «Probar» y se publica; las versiones anteriores
// quedan para restaurarlas. Las reglas del asistente no se editan acá: siguen
// en el código (server/current/assistant/prompt.js).
// API: /v2/assistant/admin/material?audience=chofer|interno y /v2/assistant/admin/derivacion
// (server/current/assistant/assistantAdmin.js).

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Card from "../components/ui/Card";
import Button from "../components/ui/Button";
import { smallMutedStyle, subtitleStyle, tableStyle, tdStyle, thStyle, titleStyle } from "../components/ui/pageStyles";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

export type MaterialDoc = { title: string; body: string; enabled: boolean };
type Version = {
  id: number | null;
  status: "files" | "draft" | "published" | "archived";
  documents: MaterialDoc[];
  note: string | null;
  updated_by: string | null;
  updated_at: string | null;
  published_by: string | null;
  published_at: string | null;
};
type Stats = { documents: number; active: number; chars: number; tokens: number };
type VersionRow = { id: number; status: "published" | "archived"; note: string | null; published_by: string | null; published_at: string | null; documents: number; active: number };
export type Audience = "chofer" | "interno";
const AUDIENCIAS: { key: Audience; label: string }[] = [
  { key: "chofer", label: "App del chofer" },
  { key: "interno", label: "Usuarios internos" },
];
type Persona = { id: number; name: string };
type TestResult = { answer: string; escalated: boolean; latency_ms: number; model?: string; usage?: { cache_read_tokens?: number | null; cache_write_tokens?: number | null; input_tokens?: number | null } };

// Igual que el servidor (material.js): 46.135 caracteres = 20.260 tokens.
const CHARS_PER_TOKEN = 2.28;

// Caracteres del prompt con estos documentos, sin las reglas (mismo armado que
// prompt.buildSystemPrompt): «<material>…</material>» con un bloque por activo.
export function materialChars(docs: MaterialDoc[]): number {
  const active = docs.filter((d) => d.enabled);
  // `<documento titulo="…">\n…\n</documento>`: 35 caracteres más el título y el texto.
  const blocks = active.reduce((n, d) => n + d.title.trim().length + d.body.trim().length + 35, 0);
  return 25 + blocks + Math.max(0, active.length - 1) * 2;
}

// Título de un .md subido: su primera línea «# …», o el nombre del archivo.
export function titleFromMarkdown(text: string, fileName: string): string {
  const m = /^#\s+(.+)$/m.exec(text);
  return (m ? m[1] : fileName.replace(/\.(md|markdown|txt)$/i, "")).trim().slice(0, 120);
}

const sameDocs = (a: MaterialDoc[], b: MaterialDoc[]) =>
  a.length === b.length && a.every((d, i) => d.title === b[i].title && d.body === b[i].body && d.enabled === b[i].enabled);

export function fecha(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("es-AR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }).format(d);
}

const sameIds = (a: number[], b: number[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

const miles = (n: number) => new Intl.NumberFormat("es-AR").format(n);

async function leer(res: Response) {
  return (await res.json().catch(() => ({}))) ?? {};
}
const mensaje = (e: any, fallback: string) => (e instanceof TypeError ? "Sin conexión con el servidor." : e?.message || fallback);

/* ===== Estilos (mismo lenguaje que FeedbackPage.tsx) ===== */
const fieldStyle: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", borderRadius: "12px", border: "1px solid var(--border)",
  background: "var(--surface-alt)", color: "var(--text-primary)", padding: "8px 10px", font: "inherit", fontSize: "14px",
};
const bodyStyle: React.CSSProperties = {
  ...fieldStyle, minHeight: "420px", resize: "vertical", fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  fontSize: "13px", lineHeight: 1.5,
};
const docItemStyle = (active: boolean): React.CSSProperties => ({
  display: "flex", alignItems: "center", gap: "6px", padding: "8px 10px", borderRadius: "12px", cursor: "pointer",
  border: `1px solid ${active ? "var(--primary, #4f8cff)" : "var(--border)"}`,
  background: active ? "var(--primary-soft, rgba(79,140,255,0.12))" : "transparent",
});
const iconBtn: React.CSSProperties = {
  background: "transparent", border: "1px solid var(--border)", borderRadius: "8px", color: "var(--text-primary)",
  cursor: "pointer", padding: "2px 7px", font: "inherit", fontSize: "12px",
};
const small: React.CSSProperties = { minHeight: "36px", padding: "6px 12px", fontSize: "13px" };
const tabStyle = (active: boolean): React.CSSProperties => ({
  padding: "8px 14px", borderRadius: "999px", cursor: "pointer", font: "inherit", fontSize: "14px",
  fontWeight: active ? 700 : 500, border: `1px solid ${active ? "var(--primary, #4f8cff)" : "var(--border)"}`,
  background: active ? "var(--primary-soft, rgba(79,140,255,0.12))" : "transparent", color: "var(--text-primary)",
});
const badge = (tone: "ok" | "warn" | "muted"): React.CSSProperties => ({
  display: "inline-block", padding: "2px 8px", borderRadius: "999px", fontSize: "12px", fontWeight: 600,
  background: tone === "ok" ? "rgba(46,160,67,0.15)" : tone === "warn" ? "rgba(210,153,34,0.18)" : "var(--surface-alt)",
  color: "var(--text-primary)", border: "1px solid var(--border)",
});

export default function AsistentePage() {
  const { token, permissions } = useAuth() as { token: string | null; permissions: string[] | null };
  const puede = (permissions ?? []).includes("asistente.gestionar");

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [flash, setFlash] = useState("");
  const [published, setPublished] = useState<Version | null>(null);
  const [draft, setDraft] = useState<Version | null>(null);
  const [reglasChars, setReglasChars] = useState(0);
  const [docs, setDocs] = useState<MaterialDoc[]>([]);
  const [note, setNote] = useState("");
  const [sel, setSel] = useState(0);
  const [busy, setBusy] = useState<null | "save" | "publish" | "discard" | "test" | "restore">(null);
  const [confirmPublish, setConfirmPublish] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState<number | null>(null);
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [question, setQuestion] = useState("");
  const [test, setTest] = useState<TestResult | null>(null);
  const [testError, setTestError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const [aud, setAud] = useState<Audience>("chofer");
  const qs = `?audience=${aud}`;
  const quienes = aud === "chofer" ? "los choferes" : "los usuarios internos";
  // A quién deriva el de internos: los elegidos (vacío = todos los Administradores Totales).
  const [totales, setTotales] = useState<Persona[]>([]);
  const [derivar, setDerivar] = useState<number[]>([]);
  const [derivarGuardado, setDerivarGuardado] = useState<number[]>([]);
  const [derivarMsg, setDerivarMsg] = useState("");

  const base = draft ?? published;
  // Nota vacía y sin nota cuentan igual (el servidor guarda null).
  const dirty = !!base && (!sameDocs(docs, base.documents) || (note.trim() || null) !== (draft?.note?.trim() || null));
  const tokens = useMemo(() => Math.round((reglasChars + materialChars(docs)) / CHARS_PER_TOKEN), [docs, reglasChars]);
  const activos = docs.filter((d) => d.enabled).length;

  const ok = (m: string) => { setFlash(m); setError(""); };

  const loadVersions = useCallback(async () => {
    const res = await authFetch(`/v2/assistant/admin/material/versions${qs}`, { token });
    const body = await leer(res);
    if (res.ok && body.ok) setVersions(body.versions || []);
  }, [token, qs]);

  const loadDerivacion = useCallback(async () => {
    const res = await authFetch("/v2/assistant/admin/derivacion", { token });
    const body = await leer(res);
    if (res.ok && body.ok) {
      setTotales(body.admin_totals || []);
      setDerivar(body.user_ids || []);
      setDerivarGuardado(body.user_ids || []);
    }
  }, [token]);

  const saveDerivacion = async () => {
    setDerivarMsg("");
    try {
      const res = await authFetch("/v2/assistant/admin/derivacion", { token, json: true, method: "PUT", body: JSON.stringify({ user_ids: derivar }) });
      const body = await leer(res);
      if (!res.ok || !body.ok) throw new Error(body.error || "No se pudo guardar");
      setDerivar(body.user_ids || []);
      setDerivarGuardado(body.user_ids || []);
      setTotales(body.admin_totals || []);
      setDerivarMsg("Guardado.");
    } catch (e: any) {
      setDerivarMsg(mensaje(e, "No se pudo guardar"));
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await authFetch(`/v2/assistant/admin/material${qs}`, { token });
      const body = await leer(res);
      if (!res.ok || !body.ok) throw new Error(body.error || "No se pudo cargar el material");
      setPublished(body.published);
      setDraft(body.draft);
      // Lo que ocupan las reglas: el total del servidor menos el material publicado.
      setReglasChars(Math.max(0, (body.stats?.published?.chars ?? 0) - materialChars(body.published.documents)));
      const from: Version = body.draft ?? body.published;
      setDocs(from.documents.map((d: MaterialDoc) => ({ ...d })));
      setNote(body.draft?.note ?? "");
      setSel(0);
      setTest(null);
      setTestError("");
      setFlash("");
      setConfirmPublish(false);
      setConfirmRestore(null);
      await loadVersions();
      if (aud === "interno") await loadDerivacion();
    } catch (e: any) {
      setError(mensaje(e, "No se pudo cargar el material"));
    } finally {
      setLoading(false);
    }
  }, [token, qs, aud, loadVersions, loadDerivacion]);

  useEffect(() => { if (puede) load(); else setLoading(false); }, [load, puede]);

  const saveDraft = async (): Promise<boolean> => {
    setBusy("save");
    try {
      const res = await authFetch(`/v2/assistant/admin/material/draft${qs}`, { token, json: true, method: "PUT", body: JSON.stringify({ documents: docs, note }) });
      const body = await leer(res);
      if (!res.ok || !body.ok) throw new Error(body.error || "No se pudo guardar el borrador");
      setDraft(body.draft);
      setDocs(body.draft.documents);
      setNote(body.draft.note ?? "");
      ok("Borrador guardado.");
      return true;
    } catch (e: any) {
      setError(mensaje(e, "No se pudo guardar el borrador"));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const publish = async () => {
    setConfirmPublish(false);
    if (dirty && !(await saveDraft())) return;
    setBusy("publish");
    try {
      const res = await authFetch(`/v2/assistant/admin/material/publish${qs}`, { token, json: true, method: "POST", body: "{}" });
      const body = await leer(res);
      if (!res.ok || !body.ok) throw new Error(body.error || "No se pudo publicar");
      setPublished(body.published);
      setDraft(null);
      setNote("");
      ok("Publicado. El asistente responde con este material desde la próxima pregunta.");
      await loadVersions();
    } catch (e: any) {
      setError(mensaje(e, "No se pudo publicar"));
    } finally {
      setBusy(null);
    }
  };

  const discard = async () => {
    setBusy("discard");
    try {
      if (draft) {
        const res = await authFetch(`/v2/assistant/admin/material/draft${qs}`, { token, method: "DELETE" });
        const body = await leer(res);
        if (!res.ok || !body.ok) throw new Error(body.error || "No se pudo descartar el borrador");
      }
      setDraft(null);
      setDocs((published?.documents ?? []).map((d) => ({ ...d })));
      setNote("");
      setSel(0);
      ok(draft ? "Borrador descartado." : "Cambios descartados.");
    } catch (e: any) {
      setError(mensaje(e, "No se pudo descartar el borrador"));
    } finally {
      setBusy(null);
    }
  };

  const restore = async (id: number) => {
    setConfirmRestore(null);
    setBusy("restore");
    try {
      const res = await authFetch(`/v2/assistant/admin/material/versions/${id}/restore${qs}`, { token, json: true, method: "POST", body: "{}" });
      const body = await leer(res);
      if (!res.ok || !body.ok) throw new Error(body.error || "No se pudo restaurar la versión");
      setDraft(body.draft);
      setDocs(body.draft.documents);
      setNote(body.draft.note ?? "");
      setSel(0);
      ok(`La versión ${id} pasó al borrador. Revisala, probala y publicala.`);
    } catch (e: any) {
      setError(mensaje(e, "No se pudo restaurar la versión"));
    } finally {
      setBusy(null);
    }
  };

  const runTest = async () => {
    setBusy("test");
    setTest(null);
    setTestError("");
    try {
      const res = await authFetch(`/v2/assistant/admin/material/test${qs}`, { token, json: true, method: "POST", body: JSON.stringify({ question, documents: docs }) });
      const body = await leer(res);
      if (!res.ok || !body.ok) throw new Error(body.error || "No se pudo probar");
      setTest(body);
    } catch (e: any) {
      setTestError(mensaje(e, "No se pudo probar"));
    } finally {
      setBusy(null);
    }
  };

  const edit = (i: number, patch: Partial<MaterialDoc>) => setDocs((ds) => ds.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= docs.length) return;
    setDocs((ds) => { const c = [...ds]; [c[i], c[j]] = [c[j], c[i]]; return c; });
    setSel(j);
  };
  const removeDoc = (i: number) => { setDocs((ds) => ds.filter((_, j) => j !== i)); setSel((s) => Math.max(0, Math.min(s, docs.length - 2))); };
  const addDoc = (d: MaterialDoc) => { setDocs((ds) => [...ds, d]); setSel(docs.length); };
  const upload = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    addDoc({ title: titleFromMarkdown(text, file.name), body: text, enabled: true });
  };

  if (!puede) {
    return (
      <Card>
        <h2 style={titleStyle}>Asistente de ayuda</h2>
        <p style={subtitleStyle}>Solo el Administrador Total puede ver y cambiar lo que sabe el asistente.</p>
      </Card>
    );
  }

  const doc = docs[sel];
  const desde = published?.status === "files"
    ? "Publicado: el material inicial que vino con el sistema."
    : `Publicado: versión ${published?.id}, ${fecha(published?.published_at)}${published?.published_by ? ` por ${published.published_by}` : ""}.`;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      <Card>
        <h2 style={titleStyle}>Asistente de ayuda</h2>
        <p style={subtitleStyle}>
          {aud === "chofer"
            ? "Lo que sabe el asistente de la app del chofer: los instructivos y las preguntas frecuentes. "
            : "Lo que sabe el asistente de los usuarios internos (botón ✦ de la barra de arriba del panel): los instructivos de cada módulo y las preguntas frecuentes. "}
          Los cambios se hacen en un borrador, se prueban y se publican; {quienes} ven el material publicado. Las reglas del
          asistente (no inventar, no mostrar sus instrucciones, {aud === "chofer" ? "derivar a coordinación" : "derivar a un Administrador Total"}) no se cambian acá.
        </p>
        <div role="tablist" aria-label="Asistente" style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "12px", alignItems: "center" }}>
          {AUDIENCIAS.map((a) => (
            <button key={a.key} type="button" role="tab" aria-selected={aud === a.key} style={tabStyle(aud === a.key)}
              disabled={!!busy || (dirty && aud !== a.key)} onClick={() => setAud(a.key)}>{a.label}</button>
          ))}
          {dirty ? <span style={smallMutedStyle}>Guardá o descartá los cambios para cambiar de solapa.</span> : null}
        </div>
      </Card>

      {loading ? <Card><div style={smallMutedStyle}>Cargando…</div></Card> : null}

      {!loading && published ? (
        <>
          <Card>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "14px" }}>
              <span>{desde}</span>
              {draft ? <span><span style={badge("warn")}>Borrador</span> guardado {fecha(draft.updated_at)}{draft.updated_by ? ` por ${draft.updated_by}` : ""}, sin publicar.</span> : null}
              {dirty ? <span><span style={badge("warn")}>Cambios sin guardar</span></span> : null}
            </div>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "12px", alignItems: "center" }}>
              <Button style={small} disabled={!dirty || !!busy} onClick={saveDraft}>{busy === "save" ? "Guardando…" : "Guardar borrador"}</Button>
              {confirmPublish ? (
                <>
                  <span style={{ fontSize: "13px" }}>{quienes.charAt(0).toUpperCase() + quienes.slice(1)} van a recibir respuestas con este material desde la próxima pregunta.</span>
                  <Button style={small} disabled={!!busy} onClick={publish}>Confirmar publicación</Button>
                  <Button variant="ghost" style={small} onClick={() => setConfirmPublish(false)}>Cancelar</Button>
                </>
              ) : (
                <Button variant="secondary" style={small} disabled={(!draft && !dirty) || !!busy} onClick={() => setConfirmPublish(true)}>
                  {busy === "publish" ? "Publicando…" : "Publicar"}
                </Button>
              )}
              <Button variant="ghost" style={small} disabled={(!draft && !dirty) || !!busy} onClick={discard}>
                {draft ? "Descartar borrador" : "Descartar cambios"}
              </Button>
            </div>
            {flash ? <div role="status" style={{ fontSize: "13px", marginTop: "10px" }}>{flash}</div> : null}
            {error ? <div role="alert" style={{ fontSize: "13px", color: "var(--danger, #d1242f)", marginTop: "10px" }}>{error}</div> : null}
          </Card>

          <Card>
            <div style={{ display: "flex", gap: "16px", flexWrap: "wrap", alignItems: "flex-start" }}>
              <div style={{ flex: "0 1 280px", minWidth: "220px", display: "flex", flexDirection: "column", gap: "6px" }}>
                {docs.map((d, i) => (
                  <div key={i} style={docItemStyle(i === sel)} onClick={() => setSel(i)} title={d.title} data-doc-index={i}>
                    <span style={{ flex: 1, minWidth: 0, fontSize: "13px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: d.enabled ? 1 : 0.55 }}>
                      {d.title || "Sin título"}{d.enabled ? "" : " (inactivo)"}
                    </span>
                    <button type="button" style={iconBtn} aria-label={`Subir ${d.title}`} disabled={i === 0} onClick={(e) => { e.stopPropagation(); move(i, -1); }}>↑</button>
                    <button type="button" style={iconBtn} aria-label={`Bajar ${d.title}`} disabled={i === docs.length - 1} onClick={(e) => { e.stopPropagation(); move(i, 1); }}>↓</button>
                  </div>
                ))}
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "6px" }}>
                  <Button variant="secondary" style={small} onClick={() => addDoc({ title: "Documento nuevo", body: "", enabled: true })}>Agregar documento</Button>
                  <Button variant="secondary" style={small} onClick={() => fileInput.current?.click()}>Subir .md</Button>
                  <input ref={fileInput} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" style={{ display: "none" }} aria-label="Archivo .md"
                    onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ""; }} />
                </div>
                <div style={{ ...smallMutedStyle, marginTop: "8px" }}>
                  {activos} de {docs.length} documentos activos · ≈ {miles(tokens)} tokens por pregunta
                </div>
              </div>

              <div style={{ flex: "1 1 420px", minWidth: 0, display: "flex", flexDirection: "column", gap: "8px" }}>
                {doc ? (
                  <>
                    <input aria-label="Título" style={{ ...fieldStyle, fontWeight: 600 }} value={doc.title} maxLength={120} onChange={(e) => edit(sel, { title: e.target.value })} />
                    <label style={{ display: "flex", gap: "8px", alignItems: "center", fontSize: "13px" }}>
                      <input type="checkbox" checked={doc.enabled} onChange={(e) => edit(sel, { enabled: e.target.checked })} />
                      Activo (el asistente lo usa para responder)
                    </label>
                    <textarea aria-label="Texto del documento" style={bodyStyle} value={doc.body} onChange={(e) => edit(sel, { body: e.target.value })} />
                    <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                      <span style={smallMutedStyle}>{miles(doc.body.length)} caracteres · texto plano o markdown</span>
                      <Button variant="ghost" style={{ ...small, marginLeft: "auto" }} onClick={() => removeDoc(sel)}>Quitar documento</Button>
                    </div>
                  </>
                ) : (
                  <div style={smallMutedStyle}>No hay documentos. Agregá uno o subí un .md.</div>
                )}
                <input aria-label="Nota del cambio" style={fieldStyle} placeholder="Nota del cambio (opcional): qué cambiaste y por qué" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
              </div>
            </div>
          </Card>

          <Card>
            <h3 style={{ margin: 0, fontSize: "16px" }}>Probar</h3>
            <p style={{ ...smallMutedStyle, fontSize: "13px" }}>
              Preguntale al asistente con lo que estás editando, aunque no lo hayas guardado. No se guarda ni cuenta para el límite de {quienes}.
            </p>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              <input aria-label="Pregunta de prueba" style={{ ...fieldStyle, flex: "1 1 320px" }} placeholder="Ej.: ¿cómo acepto un Turbo?" value={question} maxLength={1000}
                onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && question.trim() && !busy) runTest(); }} />
              <Button style={small} disabled={!question.trim() || !!busy} onClick={runTest}>{busy === "test" ? "Preguntando…" : "Probar"}</Button>
            </div>
            {testError ? <div role="alert" style={{ fontSize: "13px", color: "var(--danger, #d1242f)", marginTop: "10px" }}>{testError}</div> : null}
            {test ? (
              <div style={{ marginTop: "12px", display: "flex", flexDirection: "column", gap: "6px" }}>
                <div style={{ fontSize: "14px", lineHeight: 1.55, whiteSpace: "pre-wrap", wordBreak: "break-word", padding: "10px 12px", borderRadius: "12px", border: "1px solid var(--border)" }}>
                  {test.answer}
                </div>
                <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                  {test.escalated ? <span style={badge("warn")}>{aud === "chofer" ? "Deriva a coordinación" : "Deriva a un Administrador Total"}</span> : <span style={badge("ok")}>Responde</span>}
                  <span style={smallMutedStyle}>{(test.latency_ms / 1000).toFixed(1)} s{test.model ? ` · ${test.model}` : ""}</span>
                </div>
              </div>
            ) : null}
          </Card>

          {aud === "interno" ? (
            <Card>
              <h3 style={{ margin: 0, fontSize: "16px" }}>A quién deriva</h3>
              <p style={{ ...smallMutedStyle, fontSize: "13px" }}>
                Cuando el asistente no tiene la respuesta, ofrece escribirle por Mensajes a estas personas, con la pregunta y lo que
                respondió. Sin nadie tildado, a todos los Administradores Totales. Nunca a quien pregunta.
              </p>
              <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginTop: "6px" }}>
                {totales.map((p) => (
                  <label key={p.id} style={{ display: "flex", gap: "8px", alignItems: "center", fontSize: "14px" }}>
                    <input type="checkbox" checked={derivar.includes(p.id)}
                      onChange={(e) => setDerivar((ds) => (e.target.checked ? [...ds, p.id] : ds.filter((x) => x !== p.id)))} />
                    {p.name}
                  </label>
                ))}
                {!totales.length ? <span style={smallMutedStyle}>No hay Administradores Totales activos.</span> : null}
              </div>
              <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginTop: "10px" }}>
                <Button style={small} disabled={sameIds(derivar, derivarGuardado)} onClick={saveDerivacion}>Guardar</Button>
                <span style={smallMutedStyle}>{derivarGuardado.length ? `Deriva a ${derivarGuardado.length} ${derivarGuardado.length === 1 ? "persona" : "personas"}.` : "Deriva a todos los Administradores Totales."}</span>
                {derivarMsg ? <span role="status" style={{ fontSize: "13px" }}>{derivarMsg}</span> : null}
              </div>
            </Card>
          ) : null}

          <Card>
            <h3 style={{ margin: 0, fontSize: "16px" }}>Versiones publicadas</h3>
            {versions.length ? (
              <div style={{ overflowX: "auto", marginTop: "8px" }}>
                <table style={tableStyle}>
                  <thead>
                    <tr><th style={thStyle}>Versión</th><th style={thStyle}>Publicada</th><th style={thStyle}>Nota</th><th style={thStyle}>Documentos</th><th style={thStyle}></th></tr>
                  </thead>
                  <tbody>
                    {versions.map((v) => (
                      <tr key={v.id}>
                        <td style={tdStyle}>{v.id} {v.status === "published" ? <span style={badge("ok")}>En uso</span> : null}</td>
                        <td style={tdStyle}>{fecha(v.published_at)}{v.published_by ? ` · ${v.published_by}` : ""}</td>
                        <td style={tdStyle}>{v.note || "—"}</td>
                        <td style={tdStyle}>{v.active} de {v.documents} activos</td>
                        <td style={tdStyle}>
                          {confirmRestore === v.id ? (
                            <span style={{ display: "inline-flex", gap: "6px", flexWrap: "wrap" }}>
                              <Button style={small} disabled={!!busy} onClick={() => restore(v.id)}>Reemplazar el borrador</Button>
                              <Button variant="ghost" style={small} onClick={() => setConfirmRestore(null)}>Cancelar</Button>
                            </span>
                          ) : (
                            <Button variant="ghost" style={small} disabled={!!busy}
                              onClick={() => (draft || dirty ? setConfirmRestore(v.id) : restore(v.id))}>
                              Pasar al borrador
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div style={{ ...smallMutedStyle, marginTop: "8px" }}>Todavía no se publicó ninguna versión: el asistente usa el material inicial.</div>
            )}
          </Card>
        </>
      ) : null}

      {!loading && !published && error ? <Card><div role="alert" style={{ fontSize: "14px", color: "var(--danger, #d1242f)" }}>{error}</div></Card> : null}
    </div>
  );
}
