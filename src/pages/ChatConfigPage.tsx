// Sistema → Chat interno: permisos, asignaciones, vencimiento y archivo del
// chat. Lo configura el Administrador Total (decidido por Lean el 10-nov-2026):
//   - Permisos persona por persona: quién integra el equipo interno que
//     atiende los chats de choferes y tiendas (mientras esté vacío, atiende el
//     Administrador Total) y quién más carga asignaciones. Las difusiones
//     llegan en su fase.
//   - Asignaciones: a cada persona del equipo, tiendas, zonas y choferes. Las
//     carga el Administrador Total y quien él habilite (que ve solo esta pestaña).
//   - Vencimiento de los mensajes por tipo de charla (de fábrica 365 días, o
//     sin vencimiento). Al vencer se archivan.
//   - Archivo: los mensajes vencidos.
// API: /v2/chat/admin (server/current/chat/chatAdmin.js).

import React, { useCallback, useEffect, useState } from "react";
import Card from "../components/ui/Card";
import Button from "../components/ui/Button";
import { smallMutedStyle, subtitleStyle, tableStyle, tdStyle, thStyle, titleStyle } from "../components/ui/pageStyles";
import { useAuth } from "../context/AuthContext";
import { requestJson } from "../lib/requestJson";
import { ConversationKind, hora } from "./MensajesPage";

type Person = { id: number; name: string; username: string; profile: string | null; active?: boolean };
type Roles = { roles: Record<"team" | "broadcast" | "assign", Person[]>; team_fallback: boolean };
type Retention = Record<ConversationKind, number | null>;
type Settings = { retention_days: Retention; retention_default_days: number; retention_max_days: number };
type ArchivedConv = { id: number; kind: ConversationKind; title: string | null; archived: number; last_at: string };
type ArchivedMsg = { id: number; kind: string; body: string; created_at: string; archived_at: string | null; author_name: string | null };
type Req = (path: string, init?: { method?: string; body?: unknown }) => Promise<any>;
type Tab = "permisos" | "asignaciones" | "vencimiento" | "archivo";
type RoleKey = "team" | "assign";
type Item = { id: number; name: string; active?: boolean; drivers?: number; stores?: number; user_id?: number };
type ItemType = "store" | "zone" | "driver";
type AsigPerson = { id: number; name: string; username: string; profile: string | null; stores: Item[]; zones: Item[]; drivers: Item[] };
type UnassignedChat = { conversation_id: number; kind: "store" | "driver"; id: number; name: string; last_message_at: string };
type Asig = { people: AsigPerson[]; unassigned: { chats: UnassignedChat[]; stores: number; drivers: number } };

export const PROFILES: { value: string; label: string }[] = [
  { value: "ADMIN_TOTAL", label: "Administrador Total" },
  { value: "COORDINADOR", label: "Coordinación" },
  { value: "LIQUIDACIONES", label: "Liquidaciones" },
  { value: "PICKER", label: "Picker" },
];
const profileLabel = (p: string | null) => PROFILES.find((x) => x.value === p)?.label ?? "Administración";

export const KINDS: { key: ConversationKind; label: string }[] = [
  { key: "driver", label: "Chats de choferes" },
  { key: "store", label: "Chats de tiendas" },
  { key: "direct", label: "Charlas de a uno" },
];
export const vigencia = (d: number | null) => (d == null ? "Sin vencimiento" : `${d} días`);

const mensaje = (e: any, fallback: string) => (e instanceof TypeError ? "Sin conexión con el servidor." : e?.message || fallback);

/* ===== Estilos (mismo lenguaje que AsistentePage.tsx) ===== */
const fieldStyle: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", borderRadius: "12px", border: "1px solid var(--border)",
  background: "var(--surface-alt)", color: "var(--text-primary)", padding: "8px 10px", font: "inherit", fontSize: "14px",
};
const small: React.CSSProperties = { minHeight: "36px", padding: "6px 12px", fontSize: "13px" };
const checkStyle: React.CSSProperties = { display: "flex", gap: "8px", alignItems: "center", fontSize: "13px" };
const badge = (tone: "warn" | "muted"): React.CSSProperties => ({
  display: "inline-block", padding: "2px 8px", borderRadius: "999px", fontSize: "12px", fontWeight: 600, marginRight: "4px",
  background: tone === "warn" ? "rgba(210,153,34,0.18)" : "var(--surface-alt)",
  color: "var(--text-primary)", border: "1px solid var(--border)",
});
const tabStyle = (active: boolean): React.CSSProperties => ({
  ...small, borderRadius: "12px", cursor: "pointer", font: "inherit", fontSize: "14px", fontWeight: 600,
  border: `1px solid ${active ? "var(--primary, #4f8cff)" : "var(--border)"}`,
  background: active ? "var(--primary-soft, rgba(79,140,255,0.12))" : "transparent", color: "var(--text-primary)",
});
const errorStyle: React.CSSProperties = { fontSize: "13px", color: "var(--danger, #d1242f)", marginTop: "10px" };

function Feedback({ flash, error }: { flash: string; error: string }) {
  return (
    <>
      {flash ? <div role="status" style={{ fontSize: "13px", marginTop: "10px" }}>{flash}</div> : null}
      {error ? <div role="alert" style={errorStyle}>{error}</div> : null}
    </>
  );
}

export default function ChatConfigPage() {
  const { token } = useAuth() as { token: string | null };
  const req: Req = useCallback((path, init) => requestJson(path, { token, ...init }), [token]);
  const [caps, setCaps] = useState<{ configure: boolean; assign: boolean } | null>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<Tab>("permisos");

  useEffect(() => {
    let vigente = true;
    req("/v2/chat/admin/me")
      .then((j) => {
        if (!vigente) return;
        const c = { configure: !!j.can_configure, assign: !!(j.can_assign || j.can_configure) };
        setCaps(c);
        if (!c.configure && c.assign) setTab("asignaciones");
      })
      .catch((e) => { if (vigente) setError(mensaje(e, "No se pudieron cargar los permisos del chat")); });
    return () => { vigente = false; };
  }, [req]);
  const canConfigure = caps == null ? null : caps.configure || caps.assign;

  const tabs: { key: Tab; label: string }[] = caps?.configure ? [
    { key: "permisos", label: "Permisos" },
    { key: "asignaciones", label: "Asignaciones" },
    { key: "vencimiento", label: "Vencimiento" },
    { key: "archivo", label: "Archivo" },
  ] : [{ key: "asignaciones", label: "Asignaciones" }];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      <Card>
        <h2 style={titleStyle}>Chat interno</h2>
        <p style={subtitleStyle}>
          Cada chofer y cada tienda tienen su chat fijo con el equipo interno de Lynx. Acá se elige quién integra ese equipo,
          qué atiende cada uno, cuánto tiempo se guardan los mensajes y se consulta lo archivado. Las charlas se leen en
          Operación › Mensajes.
        </p>
      </Card>

      {canConfigure == null && !error ? <Card><div style={smallMutedStyle}>Cargando…</div></Card> : null}
      {error ? <Card><div role="alert" style={{ fontSize: "14px", color: "var(--danger, #d1242f)" }}>{error}</div></Card> : null}
      {canConfigure === false ? (
        <Card>
          <p style={{ ...subtitleStyle, marginTop: 0 }}>El chat interno lo configura el Administrador Total.</p>
        </Card>
      ) : null}

      {canConfigure ? (
        <>
          <div role="tablist" style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            {tabs.map((t) => (
              <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} style={tabStyle(tab === t.key)} onClick={() => setTab(t.key)}>{t.label}</button>
            ))}
          </div>
          {tab === "permisos" ? <PermisosTab req={req} /> : null}
          {tab === "asignaciones" ? <AsignacionesTab req={req} /> : null}
          {tab === "vencimiento" ? <VencimientoTab req={req} /> : null}
          {tab === "archivo" ? <ArchivoTab req={req} /> : null}
        </>
      ) : null}
    </div>
  );
}

/* ---------- Permisos ---------- */

const ROLE_TEXT: Record<RoleKey, { title: string; help: string; added: string; removed: string; search: string }> = {
  team: {
    title: "Equipo interno",
    help: "Las personas que atienden los chats de los choferes y las tiendas: ven todas las charlas con su historial, les responden y reciben los avisos de lo que tienen asignado. Mientras no haya nadie, los atiende el Administrador Total.",
    added: "ahora es parte del equipo interno.", removed: "salió del equipo interno.", search: "Buscar usuario",
  },
  assign: {
    title: "Cargan asignaciones",
    help: "Además del Administrador Total, quién puede repartir tiendas, zonas y choferes entre el equipo (pestaña Asignaciones).",
    added: "ahora puede cargar asignaciones.", removed: "ya no carga asignaciones.", search: "Buscar usuario para asignaciones",
  },
};

function PermisosTab({ req }: { req: Req }) {
  const [data, setData] = useState<Roles | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setData(await req("/v2/chat/admin/roles")); } catch (e) { setError(mensaje(e, "No se pudieron cargar los permisos")); }
  }, [req]);
  useEffect(() => { load(); }, [load]);
  return (
    <>
      <RoleSection role="team" req={req} data={data} reload={load} loadError={error} />
      <RoleSection role="assign" req={req} data={data} reload={load} loadError="" />
    </>
  );
}

function RoleSection({ role, req, data, reload, loadError }: { role: RoleKey; req: Req; data: Roles | null; reload: () => Promise<void>; loadError: string }) {
  const txt = ROLE_TEXT[role];
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Person[] | null>(null);
  const [flash, setFlash] = useState("");
  const [error, setError] = useState(loadError);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (loadError) setError(loadError); }, [loadError]);

  const run = async (fn: () => Promise<string | void>, fallback: string) => {
    setBusy(true); setError(""); setFlash("");
    try {
      const ok = await fn();
      if (ok) setFlash(ok);
    } catch (e) { setError(mensaje(e, fallback)); } finally { setBusy(false); }
  };

  const buscar = () => run(async () => {
    const j = await req(`/v2/chat/admin/users?q=${encodeURIComponent(q.trim())}`);
    setFound(j.users ?? []);
  }, "No se pudo buscar");

  const sumar = (p: Person) => run(async () => {
    await req(`/v2/chat/admin/roles/${role}`, { method: "POST", body: { user_ids: [p.id] } });
    await reload();
    return `${p.name} ${txt.added}`;
  }, "No se pudo sumar");

  const quitar = (p: Person) => run(async () => {
    await req(`/v2/chat/admin/roles/${role}/${p.id}`, { method: "DELETE" });
    await reload();
    return `${p.name} ${txt.removed}`;
  }, "No se pudo quitar");

  const team = data?.roles[role] ?? [];
  const ids = new Set(team.map((p) => p.id));

  return (
    <Card>
      <h3 style={{ margin: 0, fontSize: "16px" }}>{txt.title}</h3>
      <p style={{ ...smallMutedStyle, fontSize: "13px" }}>{txt.help}</p>
      {!data && !error ? <div style={smallMutedStyle}>Cargando…</div> : null}
      {role === "team" && data && data.team_fallback ? (
        <div style={{ ...badge("warn"), marginBottom: "8px" }}>Sin nadie activo en el equipo: hoy atiende el Administrador Total.</div>
      ) : null}
      {team.length ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
          {team.map((p) => (
            <span key={p.id} style={{ ...badge("muted"), display: "inline-flex", gap: "6px", alignItems: "center", padding: "4px 10px" }} data-member={p.id}>
              {p.name}
              <span style={smallMutedStyle}>{p.active === false ? "dado de baja" : profileLabel(p.profile).toLowerCase()}</span>
              <button type="button" aria-label={`Quitar a ${p.name}`} disabled={busy} onClick={() => quitar(p)}
                style={{ background: "transparent", border: "none", color: "var(--text-secondary)", cursor: "pointer", padding: 0, font: "inherit" }}>✕</button>
            </span>
          ))}
        </div>
      ) : null}

      <div style={{ marginTop: "16px", display: "flex", flexDirection: "column", gap: "10px" }}>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <input aria-label={txt.search} style={{ ...fieldStyle, flex: "1 1 260px" }} placeholder="Buscar por nombre o usuario" value={q}
            onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !busy) buscar(); }} />
          <Button variant="secondary" style={small} disabled={busy} onClick={buscar}>Buscar</Button>
        </div>
        {found ? (
          found.length ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
              {found.map((p) => (
                <Button key={p.id} variant="secondary" style={small} disabled={busy || ids.has(p.id)} onClick={() => sumar(p)}>
                  {ids.has(p.id) ? `${p.name} ✓` : `+ ${p.name}`}
                </Button>
              ))}
            </div>
          ) : <div style={smallMutedStyle}>Ningún usuario interno activo coincide con la búsqueda.</div>
        ) : null}
      </div>
      <Feedback flash={flash} error={error} />
    </Card>
  );
}

/* ---------- Asignaciones ---------- */

const TYPE_META: Record<ItemType, { list: "stores" | "zones" | "drivers"; body: string; label: string; one: string; buscar: string }> = {
  store: { list: "stores", body: "store_ids", label: "Tiendas", one: "Tienda", buscar: "Buscar por nombre o número de tienda" },
  zone: { list: "zones", body: "zone_ids", label: "Zonas", one: "Zona", buscar: "Buscar zona" },
  driver: { list: "drivers", body: "driver_ids", label: "Choferes", one: "Chofer", buscar: "Buscar chofer por nombre o usuario" },
};
const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`;
const itemLabel = (type: ItemType, x: Item) => (type === "zone"
  ? `${x.name} · ${plural(x.drivers ?? 0, "chofer", "choferes")} · ${plural(x.stores ?? 0, "tienda", "tiendas")}`
  : `${x.name}${x.active === false ? " (dado de baja)" : ""}`);

function AsignacionesTab({ req }: { req: Req }) {
  const [data, setData] = useState<Asig | null>(null);
  const [flash, setFlash] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<number | null>(null);

  useEffect(() => {
    req("/v2/chat/admin/assignments").then(setData).catch((e) => setError(mensaje(e, "No se pudieron cargar las asignaciones")));
  }, [req]);

  // Reemplaza la lista de un tipo para una persona; el servidor devuelve todo de nuevo.
  const guardar = async (p: AsigPerson, type: ItemType, ids: number[], ok: string) => {
    setBusy(true); setError(""); setFlash("");
    try {
      setData(await req(`/v2/chat/admin/assignments/${p.id}`, { method: "PUT", body: { [TYPE_META[type].body]: ids } }));
      setFlash(ok);
    } catch (e) { setError(mensaje(e, "No se pudo guardar la asignación")); } finally { setBusy(false); }
  };
  const ids = (p: AsigPerson, type: ItemType) => p[TYPE_META[type].list].map((x) => x.id);
  const agregar = (p: AsigPerson, type: ItemType, x: { id: number; name: string }) => {
    if (ids(p, type).includes(x.id)) return Promise.resolve();
    return guardar(p, type, [...ids(p, type), x.id], `Se asignó ${x.name} a ${p.name}.`);
  };
  const quitar = (p: AsigPerson, type: ItemType, x: Item) =>
    guardar(p, type, ids(p, type).filter((n) => n !== x.id), `Se le quitó ${x.name} a ${p.name}.`);

  if (!data) {
    return <Card>{error ? <div role="alert" style={errorStyle}>{error}</div> : <div style={smallMutedStyle}>Cargando…</div>}</Card>;
  }
  const sin = data.unassigned;
  return (
    <>
      <Card>
        <h3 style={{ margin: 0, fontSize: "16px" }}>Asignaciones</h3>
        <p style={{ ...smallMutedStyle, fontSize: "13px" }}>
          Qué atiende cada persona del equipo interno. Una zona trae sus choferes y las tiendas de sus códigos postales. Lo
          asignado entra en «Mis chats» de esa persona y le llegan los avisos; lo que no tiene a nadie le llega a todo el
          equipo. La asignación no limita quién lee: cualquiera del equipo abre cualquier chat y, si contesta, desde ahí
          también recibe sus avisos.
        </p>
        {!data.people.length ? <div style={smallMutedStyle}>Todavía no hay nadie en el equipo interno (pestaña Permisos).</div> : null}
        <Feedback flash={flash} error={error} />
      </Card>

      {data.people.map((p) => (
        <Card key={p.id}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }} data-person={p.id}>
            <h3 style={{ margin: 0, fontSize: "16px", flex: 1 }}>
              {p.name} <span style={{ ...smallMutedStyle, fontWeight: 400 }}>{profileLabel(p.profile).toLowerCase()}</span>
            </h3>
            <Button variant="secondary" style={small} disabled={busy} onClick={() => setAdding(adding === p.id ? null : p.id)}>
              {adding === p.id ? "Listo" : "Asignar"}
            </Button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "10px" }}>
            {(Object.keys(TYPE_META) as ItemType[]).map((type) => {
              const items = p[TYPE_META[type].list];
              return (
                <div key={type} style={{ display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "13px", minWidth: "72px", color: "var(--text-secondary)" }}>{TYPE_META[type].label}</span>
                  {items.length ? items.map((x) => (
                    <span key={x.id} style={{ ...badge("muted"), display: "inline-flex", gap: "6px", alignItems: "center", padding: "4px 10px" }}>
                      {itemLabel(type, x)}
                      <button type="button" aria-label={`Quitar ${x.name} a ${p.name}`} disabled={busy} onClick={() => quitar(p, type, x)}
                        style={{ background: "transparent", border: "none", color: "var(--text-secondary)", cursor: "pointer", padding: 0, font: "inherit" }}>✕</button>
                    </span>
                  )) : <span style={smallMutedStyle}>—</span>}
                </div>
              );
            })}
          </div>
          {adding === p.id ? <AgregarAsignacion req={req} busy={busy} onPick={(type, x) => agregar(p, type, x)} /> : null}
        </Card>
      ))}

      <Card>
        <h3 style={{ margin: 0, fontSize: "16px" }}>Sin asignar</h3>
        <p style={{ ...smallMutedStyle, fontSize: "13px" }}>
          {plural(sin.stores, "tienda activa", "tiendas activas")} y {plural(sin.drivers, "chofer activo", "choferes activos")} no
          tienen a nadie: lo que escriban le llega a todo el equipo. Abajo, los que ya escribieron.
        </p>
        {!sin.chats.length ? <div style={smallMutedStyle}>Ningún chat sin asignar tiene mensajes.</div> : (
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead><tr><th style={thStyle}>Tipo</th><th style={thStyle}>Nombre</th><th style={thStyle}>Último mensaje</th><th style={thStyle}>Asignar a</th></tr></thead>
              <tbody>
                {sin.chats.map((c) => (
                  <tr key={c.conversation_id} data-unassigned={c.conversation_id}>
                    <td style={tdStyle}>{TYPE_META[c.kind].one}</td>
                    <td style={tdStyle}>{c.name}</td>
                    <td style={tdStyle}>{hora(c.last_message_at)}</td>
                    <td style={tdStyle}>
                      <select aria-label={`Asignar ${c.name}`} style={{ ...fieldStyle, width: "auto" }} disabled={busy || !data.people.length} value=""
                        onChange={(e) => {
                          const p = data.people.find((x) => x.id === Number(e.target.value));
                          if (p) agregar(p, c.kind, { id: c.id, name: c.name });
                        }}>
                        <option value="">Elegí a alguien…</option>
                        {data.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

function AgregarAsignacion({ req, busy, onPick }: { req: Req; busy: boolean; onPick: (type: ItemType, x: Item) => void }) {
  const [type, setType] = useState<ItemType>("zone");
  const [buscar, setBuscar] = useState("");
  const [lista, setLista] = useState<Item[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let vigente = true;
    setLista(null);
    const t = setTimeout(() => {
      setError("");
      req(`/v2/chat/admin/assignments/options?type=${type}&q=${encodeURIComponent(buscar.trim())}`)
        .then((j) => { if (vigente) setLista(j.options ?? []); })
        .catch((e) => { if (vigente) setError(mensaje(e, "No se pudo buscar")); });
    }, 250);
    return () => { vigente = false; clearTimeout(t); };
  }, [type, buscar, req]);

  return (
    <div style={{ marginTop: "14px", paddingTop: "12px", borderTop: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: "10px" }}>
      <div role="group" aria-label="Qué asignar" style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
        {(["zone", "store", "driver"] as ItemType[]).map((k) => (
          <button key={k} type="button" aria-pressed={type === k} style={tabStyle(type === k)} onClick={() => setType(k)}>{TYPE_META[k].one}</button>
        ))}
      </div>
      <input aria-label={TYPE_META[type].buscar} style={fieldStyle} placeholder={TYPE_META[type].buscar} value={buscar} onChange={(e) => setBuscar(e.target.value)} />
      {lista == null && !error ? <div style={smallMutedStyle}>Cargando…</div> : null}
      {lista && !lista.length ? <div style={smallMutedStyle}>Nada coincide con la búsqueda.</div> : null}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", maxHeight: "30vh", overflowY: "auto" }}>
        {(lista ?? []).map((x) => (
          <Button key={x.id} variant="secondary" style={small} disabled={busy} onClick={() => onPick(type, x)}>+ {itemLabel(type, x)}</Button>
        ))}
      </div>
      {error ? <div role="alert" style={errorStyle}>{error}</div> : null}
    </div>
  );
}

/* ---------- Vencimiento ---------- */

function VencimientoTab({ req }: { req: Req }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [form, setForm] = useState<Record<ConversationKind, { vence: boolean; dias: number }> | null>(null);
  const [flash, setFlash] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const show = useCallback((s: Settings) => {
    setSettings(s);
    setForm(Object.fromEntries(KINDS.map(({ key }) => [key, { vence: s.retention_days[key] != null, dias: s.retention_days[key] ?? s.retention_default_days }])) as any);
  }, []);
  useEffect(() => {
    req("/v2/chat/admin/settings").then(show).catch((e) => setError(mensaje(e, "No se pudo cargar el vencimiento")));
  }, [req, show]);

  const guardar = async () => {
    if (!form) return;
    setBusy(true); setError(""); setFlash("");
    try {
      const retention_days = Object.fromEntries(KINDS.map(({ key }) => [key, form[key].vence ? form[key].dias : null]));
      show(await req("/v2/chat/admin/settings", { method: "PUT", body: { retention_days } }));
      setFlash("Vencimiento guardado.");
    } catch (e) { setError(mensaje(e, "No se pudo guardar")); } finally { setBusy(false); }
  };

  return (
    <Card>
      <h3 style={{ margin: 0, fontSize: "16px" }}>Vencimiento de los mensajes</h3>
      <p style={{ ...smallMutedStyle, fontSize: "13px" }}>
        Pasado el plazo, los mensajes se archivan: dejan de verse en las charlas y quedan en la pestaña Archivo. De fábrica,
        {` ${settings?.retention_default_days ?? 365} días.`}
      </p>
      {!form && !error ? <div style={smallMutedStyle}>Cargando…</div> : null}
      {form && settings ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {KINDS.map(({ key, label }) => (
            <div key={key} style={{ display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontSize: "14px", minWidth: "160px" }}>{label}</span>
              <label style={checkStyle}>
                <input type="checkbox" aria-label={`${label}: vencen`} checked={form[key].vence}
                  onChange={(e) => setForm({ ...form, [key]: { ...form[key], vence: e.target.checked } })} />
                Vencen a los
              </label>
              <input type="number" aria-label={`${label}: días`} min={1} max={settings.retention_max_days} disabled={!form[key].vence}
                style={{ ...fieldStyle, width: "100px" }} value={form[key].dias}
                onChange={(e) => setForm({ ...form, [key]: { ...form[key], dias: Number(e.target.value) } })} />
              <span style={smallMutedStyle}>días · hoy: {vigencia(settings.retention_days[key])}</span>
            </div>
          ))}
          <div><Button style={small} disabled={busy} onClick={guardar}>Guardar</Button></div>
        </div>
      ) : null}
      <Feedback flash={flash} error={error} />
    </Card>
  );
}

/* ---------- Archivo ---------- */

function ArchivoTab({ req }: { req: Req }) {
  const [list, setList] = useState<ArchivedConv[] | null>(null);
  const [open, setOpen] = useState<ArchivedConv | null>(null);
  const [msgs, setMsgs] = useState<ArchivedMsg[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    req("/v2/chat/admin/archive").then((j) => setList(j.conversations ?? [])).catch((e) => setError(mensaje(e, "No se pudo cargar el archivo")));
  }, [req]);

  const ver = async (c: ArchivedConv) => {
    setOpen(c); setMsgs(null); setError("");
    try {
      const j = await req(`/v2/chat/admin/archive/conversations/${c.id}/messages`);
      setMsgs(j.messages ?? []);
    } catch (e) { setError(mensaje(e, "No se pudieron cargar los mensajes")); }
  };
  const tipo = (k: ConversationKind) => KINDS.find((x) => x.key === k)?.label ?? k;

  return (
    <>
      <Card>
        <h3 style={{ margin: 0, fontSize: "16px" }}>Archivo</h3>
        <p style={{ ...smallMutedStyle, fontSize: "13px" }}>
          Los mensajes que pasaron el plazo de vencimiento. Solo los ve el Administrador Total.
        </p>
        {!list && !error ? <div style={smallMutedStyle}>Cargando…</div> : null}
        {list && !list.length ? <div style={smallMutedStyle}>No hay nada archivado.</div> : null}
        {list && list.length ? (
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead><tr><th style={thStyle}>Tipo</th><th style={thStyle}>Charla</th><th style={thStyle}>Mensajes</th><th style={thStyle}>Último</th><th style={thStyle}></th></tr></thead>
              <tbody>
                {list.map((c) => (
                  <tr key={c.id}>
                    <td style={tdStyle}>{tipo(c.kind)}</td>
                    <td style={tdStyle}>{c.title || "—"}</td>
                    <td style={tdStyle}>{c.archived}</td>
                    <td style={tdStyle}>{hora(c.last_at)}</td>
                    <td style={tdStyle}><Button variant="ghost" style={small} onClick={() => ver(c)}>Ver</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {error ? <div role="alert" style={errorStyle}>{error}</div> : null}
      </Card>
      {open ? (
        <Card>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <h3 style={{ margin: 0, fontSize: "16px", flex: 1 }}>{tipo(open.kind)}{open.title ? ` · ${open.title}` : ""}</h3>
            <Button variant="ghost" style={small} onClick={() => setOpen(null)}>Cerrar</Button>
          </div>
          {!msgs ? <div style={{ ...smallMutedStyle, marginTop: "8px" }}>Cargando…</div> : null}
          <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "10px", maxHeight: "60vh", overflowY: "auto" }}>
            {(msgs ?? []).map((m) => (
              <div key={m.id}>
                <div style={smallMutedStyle}>{m.kind === "handoff" ? "Derivado por el asistente · " : ""}{m.author_name ?? "Sistema"} · {hora(m.created_at)}</div>
                <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: "14px" }}>{m.body}</div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}
    </>
  );
}
