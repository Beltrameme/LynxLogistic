// Nueva charla: con alguien del equipo (el directorio, con quién está en
// línea) o, para el equipo interno, con un chofer (su charla fija, la misma
// que el chofer ve como «Lynx») o con una tienda (la que ven sus sellers).
// Se busca por nombre o usuario (las tiendas, por nombre o número). Misma
// lógica que ya existía en MensajesPage.tsx, solo movida a su propio archivo.
import React, { useEffect, useState } from "react";
import type { Driver, Person, Store } from "./chatTypes";
import Button from "../ui/Button";
import { smallMutedStyle } from "../ui/pageStyles";
import OnlineDot from "./OnlineDot";

export type Req = (path: string, init?: { method?: string; body?: unknown }) => Promise<any>;

type Modo = "persona" | "chofer" | "tienda";
const MODOS: Record<Modo, { path: string; key: string; label: string; buscar: string; vacio: string; error: string }> = {
  persona: { path: "/v2/chat/people", key: "people", label: "Con alguien del equipo", buscar: "Buscar persona",
    vacio: "Nadie del equipo coincide con la búsqueda.", error: "No se pudo cargar el directorio" },
  chofer: { path: "/v2/chat/drivers", key: "drivers", label: "Con un chofer", buscar: "Buscar chofer",
    vacio: "Ningún chofer activo coincide con la búsqueda.", error: "No se pudieron cargar los choferes" },
  tienda: { path: "/v2/chat/stores", key: "stores", label: "Con una tienda", buscar: "Buscar tienda",
    vacio: "Ninguna tienda activa coincide con la búsqueda.", error: "No se pudieron cargar las tiendas" },
};
const PERFIL: Record<string, string> = { ADMIN_TOTAL: "Administrador Total", COORDINADOR: "Coordinación", LIQUIDACIONES: "Liquidaciones", PICKER: "Picker" };
const sellersLabel = (n: number) => (n === 0 ? "sin sellers" : n === 1 ? "1 seller" : `${n} sellers`);
const mensaje = (e: any, fallback: string) => (e instanceof TypeError ? "Sin conexión con el servidor." : e?.message || fallback);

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
const itemStyle: React.CSSProperties = {
  display: "flex", flexDirection: "column", gap: "2px", padding: "10px 12px", borderRadius: "12px", cursor: "pointer",
  border: "1px solid var(--border)", background: "transparent", textAlign: "left", font: "inherit", color: "var(--text-primary)", width: "100%",
};

export default function NuevaCharla({ req, isTeam, onOpen, onCancel }: { req: Req; isTeam: boolean; onOpen: (id: number) => void; onCancel: () => void }) {
  const [modo, setModo] = useState<Modo>("persona");
  const [lista, setLista] = useState<(Person | Driver | Store)[] | null>(null);
  const [buscar, setBuscar] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let vigente = true;
    setLista(null);
    const t = setTimeout(() => {
      setError("");
      const m = MODOS[modo];
      req(`${m.path}?q=${encodeURIComponent(buscar.trim())}`)
        .then((j) => { if (vigente) setLista(j[m.key] ?? []); })
        .catch((e) => { if (vigente) setError(mensaje(e, m.error)); });
    }, 250);
    return () => { vigente = false; clearTimeout(t); };
  }, [buscar, modo, req]);

  const abrir = async (x: Person | Driver | Store) => {
    if (x.conversation_id) return onOpen(x.conversation_id);
    setBusy(true);
    setError("");
    try {
      const j = modo === "persona"
        ? await req("/v2/chat/direct", { method: "POST", body: { user_id: x.id } })
        : await req(`/v2/chat/${modo === "chofer" ? "drivers" : "stores"}/${x.id}/conversation`, { method: "POST" });
      onOpen(j.conversation_id);
    } catch (e) {
      setError(mensaje(e, "No se pudo abrir la charla"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px", padding: "16px", height: "100%", minHeight: 0, overflowY: "auto" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
        <h3 style={{ margin: 0, fontSize: "16px", flex: 1 }}>Nueva charla</h3>
        <Button variant="ghost" style={small} onClick={onCancel}>Cancelar</Button>
      </div>
      {isTeam ? (
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          {(Object.keys(MODOS) as Modo[]).map((k) => (
            <button type="button" key={k} style={chipStyle(modo === k)} aria-pressed={modo === k} onClick={() => setModo(k)}>{MODOS[k].label}</button>
          ))}
        </div>
      ) : null}
      <input aria-label={MODOS[modo].buscar} style={fieldStyle} placeholder={modo === "tienda" ? "Buscar por nombre o número de tienda" : "Buscar por nombre o usuario"}
        value={buscar} onChange={(e) => setBuscar(e.target.value)} />
      {lista == null && !error ? <div style={smallMutedStyle}>Cargando…</div> : null}
      {lista && !lista.length ? (
        <div style={smallMutedStyle}>{MODOS[modo].vacio}</div>
      ) : null}
      <div style={{ display: "flex", flexDirection: "column", gap: "6px", overflowY: "auto" }}>
        {(lista ?? []).map((x) => (
          <button type="button" key={x.id} style={itemStyle} disabled={busy} onClick={() => abrir(x)}>
            <span style={{ display: "flex", gap: "8px", alignItems: "center" }}>
              {"online" in x ? <OnlineDot on={x.online} /> : null}
              <span style={{ flex: 1, fontSize: "14px" }}>{x.name}</span>
              <span style={smallMutedStyle}>
                {["profile" in x ? PERFIL[x.profile ?? ""] ?? "Administración" : null, "sellers" in x ? `#${x.id} · ${sellersLabel(x.sellers)}` : null,
                  "online" in x && x.online ? "en línea" : null,
                  x.conversation_id ? "ya hay charla" : null].filter(Boolean).join(" · ")}
              </span>
            </span>
          </button>
        ))}
      </div>
      {error ? <div role="alert" style={{ fontSize: "13px", color: "var(--danger, #d1242f)" }}>{error}</div> : null}
    </div>
  );
}
