// Configuración → Roles. Un rol es un paquete de permisos del catálogo del
// servidor (server/auth/permissions.js); se asigna a usuarios internos desde
// la ficha de Usuarios y suma permisos a los que la persona ya tiene.
// Rutas: /v2/access (server/current/access/access.js).
import React, { useCallback, useEffect, useMemo, useState } from "react";
import Card from "../components/ui/Card";
import Button from "../components/ui/Button";
import Input from "../components/ui/Input";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

type Permission = { key: string; module: string; description: string };
type Role = { id: number; name: string; description: string | null; is_system: boolean; permissions: string[]; users_count: number; locked?: string | null };
type RoleUser = { user_id: number; username: string; first_name: string | null; last_name: string | null; active: boolean };
type Draft = { id: number | null; name: string; description: string; permissions: string[]; system: boolean };

const titleStyle: React.CSSProperties = { margin: 0, fontSize: "24px", fontWeight: 700, color: "var(--text-primary)" };
const subtitleStyle: React.CSSProperties = { margin: "8px 0 0 0", color: "var(--text-secondary)", fontSize: "15px", lineHeight: 1.6 };
const smallMutedStyle: React.CSSProperties = { fontSize: "12px", color: "var(--text-secondary)" };
const tableStyle: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "14px" };
const thStyle: React.CSSProperties = { textAlign: "left", padding: "10px 12px", borderBottom: "1px solid var(--border)", color: "var(--text-secondary)", fontWeight: 600, fontSize: "12px", textTransform: "uppercase", letterSpacing: "0.04em", whiteSpace: "nowrap" };
const tdStyle: React.CSSProperties = { padding: "10px 12px", borderBottom: "1px solid var(--border)", color: "var(--text-primary)", verticalAlign: "top" };
const panelStyle: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: "14px", background: "rgba(255,255,255,0.03)", padding: "12px 14px" };
const labelStyle: React.CSSProperties = { display: "block", fontSize: "13px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "6px" };

function Modal({ title, onClose, children, width = "640px" }: { title: React.ReactNode; onClose: () => void; children: React.ReactNode; width?: string }) {
  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "40px 16px", zIndex: 100, overflowY: "auto" }}>
      <div role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: width }}>
        <Card>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "16px" }}>
            <h3 style={{ margin: 0, fontSize: "18px", color: "var(--text-primary)" }}>{title}</h3>
            <Button variant="ghost" onClick={onClose}>Cerrar</Button>
          </div>
          {children}
        </Card>
      </div>
    </div>
  );
}

// Agrupa el catálogo por módulo conservando el orden en que llega.
function byModule(catalog: Permission[]): [string, Permission[]][] {
  const groups = new Map<string, Permission[]>();
  for (const p of catalog) groups.set(p.module, [...(groups.get(p.module) ?? []), p]);
  return [...groups.entries()];
}

const fullName = (u: RoleUser) => [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username;

export default function RolesPage() {
  const { token, permissions: own } = useAuth() as { token: string | null; permissions: string[] | null };
  // Solo se puede poner en un rol un permiso que uno tiene (el servidor lo
  // exige), salvo los del perfil Picker, que da cualquiera que da accesos.
  const [free, setFree] = useState<string[]>([]);
  const puedeDar = (key: string) => (own ?? []).includes(key) || free.includes(key);
  const req = useCallback(async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const response = await authFetch(path, { token, method: init.method ?? "GET", json: init.body !== undefined, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    const json = await response.json().catch(() => ({}));
    if (!response.ok || json?.ok === false) throw new Error(json?.error || `Error ${response.status}`);
    return json;
  }, [token]);

  const [roles, setRoles] = useState<Role[]>([]);
  const [catalog, setCatalog] = useState<Permission[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [usersOf, setUsersOf] = useState<Role | null>(null);
  const [roleUsers, setRoleUsers] = useState<RoleUser[] | null>(null);
  const [usersError, setUsersError] = useState<string | null>(null);
  // Asignar desde acá (no solo desde Usuarios): quien da accesos no siempre
  // administra internos (auditoría 19-nov, PAN-14).
  const [internalUsers, setInternalUsers] = useState<RoleUser[]>([]);
  const [toAssign, setToAssign] = useState("");

  const modules = useMemo(() => byModule(catalog), [catalog]);
  const moduleOf = useMemo(() => new Map(catalog.map((p) => [p.key, p.module])), [catalog]);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const [r, c] = await Promise.all([req("/v2/access/roles"), req("/v2/access/catalog")]);
      setRoles(r.roles ?? []);
      setCatalog(c.permissions ?? []);
      setFree(Array.isArray(c.free) ? c.free : []);
    } catch (e: any) { setError(e.message); } finally { setLoading(false); }
  }, [req]);
  useEffect(() => { load(); }, [load]);

  const flash = (msg: string) => { setNotice(msg); window.setTimeout(() => setNotice(null), 6000); };

  const openNew = () => { setDraftError(null); setDraft({ id: null, name: "", description: "", permissions: [], system: false }); };
  const openEdit = (role: Role) => { setDraftError(null); setDraft({ id: role.id, name: role.name, description: role.description ?? "", permissions: [...role.permissions], system: role.is_system }); };

  const togglePermission = (key: string, checked: boolean) =>
    setDraft((d) => (d ? { ...d, permissions: checked ? [...d.permissions.filter((k) => k !== key), key] : d.permissions.filter((k) => k !== key) } : d));
  const toggleModule = (items: Permission[], checked: boolean) =>
    setDraft((d) => {
      if (!d) return d;
      const keys = items.map((p) => p.key);
      const rest = d.permissions.filter((k) => !keys.includes(k));
      const kept = d.permissions.filter((k) => keys.includes(k));
      return { ...d, permissions: checked ? [...rest, ...new Set([...kept, ...keys.filter(puedeDar)])] : rest };
    });

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    if (!draft.name.trim()) { setDraftError("El rol necesita un nombre."); return; }
    setSaving(true); setDraftError(null);
    try {
      const body = { name: draft.name.trim(), description: draft.description.trim() || null, ...(draft.system ? {} : { permissions: draft.permissions }) };
      if (draft.id) await req(`/v2/access/roles/${draft.id}`, { method: "PUT", body });
      else await req("/v2/access/roles", { method: "POST", body });
      flash(draft.id ? `Rol «${body.name}» actualizado` : `Rol «${body.name}» creado`);
      setDraft(null);
      load();
    } catch (err: any) { setDraftError(err.message); } finally { setSaving(false); }
  };

  const remove = async (role: Role) => {
    if (!window.confirm(`¿Eliminar el rol «${role.name}»? Esta acción no se puede deshacer.`)) return;
    try {
      await req(`/v2/access/roles/${role.id}`, { method: "DELETE" });
      flash(`Rol «${role.name}» eliminado`);
      load();
    } catch (e: any) { setError(e.message); }
  };

  const openUsers = async (role: Role) => {
    setUsersOf(role); setRoleUsers(null); setUsersError(null); setToAssign("");
    try {
      const [holders, all] = await Promise.all([req(`/v2/access/roles/${role.id}/users`), req("/v2/access/internal-users")]);
      setRoleUsers(holders.users ?? []);
      setInternalUsers(all.users ?? []);
    } catch (e: any) { setUsersError(e.message); }
  };

  // Darle el rol a una persona: se lee su lista actual y se guarda con este.
  const assign = async (role: Role) => {
    const userId = Number(toAssign);
    if (!userId) return;
    setUsersError(null);
    try {
      const current = await req(`/v2/access/users/${userId}/roles`);
      const next = [...new Set([...(current.role_ids ?? []), role.id])];
      await req(`/v2/access/users/${userId}/roles`, { method: "PUT", body: { role_ids: next } });
      setToAssign("");
      setRoleUsers((await req(`/v2/access/roles/${role.id}/users`)).users ?? []);
      load();
    } catch (e: any) { setUsersError(e.message); }
  };

  // Quitarle el rol a una persona: se lee su lista actual y se guarda sin este.
  const unassign = async (role: Role, user: RoleUser) => {
    if (!window.confirm(`¿Quitarle el rol «${role.name}» a ${fullName(user)}?`)) return;
    setUsersError(null);
    try {
      const current = await req(`/v2/access/users/${user.user_id}/roles`);
      const next = (current.role_ids ?? []).filter((id: number) => id !== role.id);
      await req(`/v2/access/users/${user.user_id}/roles`, { method: "PUT", body: { role_ids: next } });
      setRoleUsers((list) => (list ?? []).filter((u) => u.user_id !== user.user_id));
      load();
    } catch (e: any) { setUsersError(e.message); }
  };

  const summary = (role: Role) => {
    if (!role.permissions.length) return "Sin permisos";
    const mods = [...new Set(role.permissions.map((k) => moduleOf.get(k)).filter(Boolean))];
    return `${role.permissions.length} permiso${role.permissions.length === 1 ? "" : "s"} · ${mods.join(", ")}`;
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      <Card>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "16px", flexWrap: "wrap" }}>
          <div style={{ maxWidth: "720px" }}>
            <h2 style={titleStyle}>Roles</h2>
            <p style={subtitleStyle}>
              Un rol es un paquete de permisos. Se asigna desde la ficha de cada usuario administrador o desde «Usuarios» en cada rol; una persona puede tener varios y cada uno suma permisos a los que ya tiene.
            </p>
          </div>
          <Button onClick={openNew}>Nuevo rol</Button>
        </div>
        <div style={{ ...panelStyle, marginTop: "16px", fontSize: "13px", color: "var(--text-secondary)", lineHeight: 1.6 }}>
          <strong style={{ color: "var(--text-primary)" }}>Cómo suma:</strong> todas las pantallas deciden por permisos. Lo que cada persona ya tenía por su ficha (casillas y perfil) lo sigue teniendo, y sus roles le suman más.
        </div>
      </Card>

      {error ? <div role="alert" style={{ ...panelStyle, borderColor: "var(--danger)", color: "var(--danger)" }}>{error}</div> : null}
      {notice ? <div role="status" style={{ ...panelStyle, borderColor: "var(--success)", color: "var(--success)" }}>{notice}</div> : null}

      <Card>
        {loading ? (
          <p style={smallMutedStyle}>Cargando roles…</p>
        ) : roles.length === 0 ? (
          <p style={{ ...subtitleStyle, margin: 0 }}>Todavía no hay roles. Creá el primero con «Nuevo rol».</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>Rol</th>
                  <th style={thStyle}>Permisos</th>
                  <th style={thStyle}>Usuarios</th>
                  <th style={thStyle} />
                </tr>
              </thead>
              <tbody>
                {roles.map((role) => (
                  <tr key={role.id}>
                    <td style={tdStyle}>
                      <strong>{role.name}</strong>
                      {role.description ? <div style={smallMutedStyle}>{role.description}</div> : null}
                      {role.locked ? <div style={{ ...smallMutedStyle, marginTop: "4px" }}>No lo podés modificar: {role.locked}</div> : null}
                    </td>
                    <td style={tdStyle}>{summary(role)}</td>
                    <td style={tdStyle}>{role.users_count}</td>
                    <td style={{ ...tdStyle, whiteSpace: "nowrap", textAlign: "right" }}>
                      {role.locked ? null : <Button variant="ghost" onClick={() => openEdit(role)}>Editar</Button>}
                      <Button variant="ghost" onClick={() => openUsers(role)}>Usuarios</Button>
                      {role.is_system || role.locked ? null : <Button variant="ghost" onClick={() => remove(role)}>Eliminar</Button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {draft ? (
        <Modal title={draft.id ? "Editar rol" : "Nuevo rol"} onClose={() => (saving ? undefined : setDraft(null))} width="760px">
          <form onSubmit={save} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            <div>
              <label style={labelStyle} htmlFor="role-name">Nombre</label>
              <Input id="role-name" value={draft.name} maxLength={80} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Ej.: Coordinador de Turbo" />
            </div>
            <div>
              <label style={labelStyle} htmlFor="role-description">Descripción (opcional)</label>
              <Input id="role-description" value={draft.description} maxLength={300} onChange={(e) => setDraft({ ...draft, description: e.target.value })} placeholder="Para qué sirve este rol" />
            </div>
            <div>
              <div style={labelStyle}>Permisos ({draft.permissions.length} de {catalog.length})</div>
              {draft.system ? <p style={{ ...smallMutedStyle, margin: "0 0 8px 0" }}>Es un rol del sistema: se le cambian el nombre y la descripción, no los permisos.</p> : null}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))", gap: "12px" }}>
                {modules.map(([module, items]) => {
                  const selected = items.filter((p) => draft.permissions.includes(p.key)).length;
                  return (
                    <fieldset key={module} style={{ ...panelStyle, margin: 0 }}>
                      <legend style={{ padding: "0 6px", fontSize: "13px", fontWeight: 600, color: "var(--text-primary)" }}>{module}</legend>
                      {items.length > 1 ? (
                        <label style={{ display: "flex", gap: "8px", alignItems: "center", fontSize: "12px", color: "var(--text-secondary)", marginBottom: "8px", cursor: "pointer" }}>
                          <input type="checkbox" checked={selected === items.length} disabled={draft.system} onChange={(e) => toggleModule(items, e.target.checked)} />
                          Todos los de {module}
                        </label>
                      ) : null}
                      <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                        {items.map((p) => (
                          <label key={p.key} style={{ display: "flex", gap: "8px", alignItems: "flex-start", fontSize: "14px", color: "var(--text-primary)", cursor: "pointer" }}>
                            <input type="checkbox" checked={draft.permissions.includes(p.key)} disabled={draft.system || (!draft.permissions.includes(p.key) && !puedeDar(p.key))} onChange={(e) => togglePermission(p.key, e.target.checked)} style={{ marginTop: "3px" }} />
                            <span>{p.description}{!puedeDar(p.key) ? <span style={{ color: "var(--text-secondary)", fontSize: "12px" }}> · no lo tenés, no podés darlo</span> : null}</span>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  );
                })}
              </div>
            </div>
            {draftError ? <div role="alert" style={{ color: "var(--danger)", fontSize: "14px" }}>{draftError}</div> : null}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
              <Button variant="secondary" onClick={() => setDraft(null)} disabled={saving}>Cancelar</Button>
              <Button type="submit" disabled={saving}>{saving ? "Guardando…" : "Guardar"}</Button>
            </div>
          </form>
        </Modal>
      ) : null}

      {usersOf ? (
        <Modal title={`Usuarios con el rol «${usersOf.name}»`} onClose={() => setUsersOf(null)}>
          {usersError ? <div role="alert" style={{ color: "var(--danger)", fontSize: "14px", marginBottom: "10px" }}>{usersError}</div> : null}
          {roleUsers === null ? (
            usersError ? null : <p style={smallMutedStyle}>Cargando…</p>
          ) : roleUsers.length === 0 ? (
            <p style={{ ...subtitleStyle, margin: 0 }}>Nadie tiene este rol todavía.</p>
          ) : (
            <table style={tableStyle}>
              <tbody>
                {roleUsers.map((u) => (
                  <tr key={u.user_id}>
                    <td style={tdStyle}>
                      {fullName(u)} <span style={smallMutedStyle}>· {u.username}{u.active === false ? " · inactivo" : ""}</span>
                    </td>
                    <td style={{ ...tdStyle, textAlign: "right" }}>
                      <Button variant="ghost" onClick={() => unassign(usersOf, u)}>Quitar</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {roleUsers !== null ? (
            <div style={{ display: "flex", gap: "10px", marginTop: "14px", flexWrap: "wrap", alignItems: "center" }}>
              <select aria-label="Persona a la que darle el rol" value={toAssign} onChange={(e) => setToAssign(e.target.value)}
                style={{ minHeight: "40px", padding: "0 10px", borderRadius: "12px", border: "1px solid var(--border)", background: "var(--surface-alt)", color: "var(--text-primary)", font: "inherit", minWidth: "240px" }}>
                <option value="">Elegir persona…</option>
                {internalUsers.filter((u) => !(roleUsers ?? []).some((h) => h.user_id === u.user_id)).map((u) => (
                  <option key={u.user_id} value={u.user_id}>{fullName(u)} · {u.username}</option>
                ))}
              </select>
              <Button onClick={() => assign(usersOf)} disabled={!toAssign}>Darle el rol</Button>
            </div>
          ) : null}
        </Modal>
      ) : null}
    </div>
  );
}
