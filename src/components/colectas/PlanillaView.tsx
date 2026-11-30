// Colectas en vivo · Planilla (27-nov-2026, informe de Lautaro puntos 5 y 12).
// Como la planilla de control que usaba coordinación: una fila por cliente,
// una columna por pasada (hora y colecta), «Agrega» para las eventuales,
// total, Current y remanente; los clientes agrupados por el chofer de su
// primera pasada. Lo que falta cargar se escribe en la celda y Enter baja a la
// fila siguiente; usa el mismo endpoint que declarar desde la web. Una cantidad
// ya declarada se corrige con la corrección guiada (no se pisa en silencio).
// Lo que declara el chofer desde la app aparece solo.
import React, { useRef, useState } from "react";
import Button from "../ui/Button";
import CorregirDeclaracionModal from "./CorregirDeclaracionModal";
import { ESTADO_PASADAS, PasadaAgrega, PasadaCelda, PasadaEsperada, PlanillaGrupo, TiendaPasadas } from "./enVivoGroups";

type Req = (path: string, init?: RequestInit) => Promise<any>;

const small: React.CSSProperties = { fontSize: 12, color: "var(--text-secondary)" };
const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: 14 };
const th: React.CSSProperties = { textAlign: "left", padding: "8px 10px", borderBottom: "1px solid var(--border)", color: "var(--text-secondary)", fontWeight: 600, fontSize: 12, textTransform: "uppercase", letterSpacing: "0.04em", whiteSpace: "nowrap" };
const td: React.CSSProperties = { padding: "8px 10px", borderBottom: "1px solid var(--border)", color: "var(--text-primary)", verticalAlign: "top" };
const num: React.CSSProperties = { ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" };
const warn = "var(--warning, #d29922)";
const TONO = { ok: "var(--success)", warn, danger: "var(--danger)", muted: "var(--text-secondary)" } as const;
const pill = (color: string): React.CSSProperties => ({ display: "inline-flex", alignItems: "center", padding: "2px 8px", borderRadius: 999, fontSize: 11, fontWeight: 600, border: `1px solid ${color}`, color, whiteSpace: "nowrap" });
const hhmm = (t: string | null | undefined) => (t ? t.slice(0, 5) : "—");
const POR_LABEL = { chofer: "Chofer", grupo: "Grupo", cliente: "Cliente" } as const;
const fmt = (n: number | null | undefined) => (n === null || n === undefined ? "—" : n.toLocaleString("es-AR"));
const inputStyle: React.CSSProperties = { width: 72, padding: "6px 8px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--surface-alt)", color: "var(--text-primary)", fontSize: 14, textAlign: "right" };

type Abierta = { routeId: number; stop: PasadaCelda & { stop_id: number }; storeName: string | null };

// Enter baja al siguiente campo de la misma columna (o al primero de la columna siguiente).
function bajar(desde: HTMLInputElement) {
  const todos = Array.from(document.querySelectorAll<HTMLInputElement>("input[data-planilla]"));
  const col = desde.dataset.planilla;
  const mismaCol = todos.filter((i) => i.dataset.planilla === col);
  const siguiente = mismaCol[mismaCol.indexOf(desde) + 1] ?? todos[todos.indexOf(desde) + 1];
  siguiente?.focus();
  siguiente?.select();
}

function Celda({ c, col, titulo, storeName, canEdit, req, onChanged, onCorregir }: {
  c: PasadaCelda; col: string; titulo: string; storeName: string | null; canEdit: boolean; req: Req;
  onChanged: () => void; onCorregir: (a: Abierta) => void;
}) {
  const [valor, setValor] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const enviado = useRef<string | null>(null);

  if (c.stop_id === null || c.route_id === null) {
    return (
      <div>
        <span style={pill("var(--danger)")}>Falta</span>
        <div style={{ ...small, marginTop: 2 }}>{titulo}</div>
      </div>
    );
  }
  const quien = c.declared_count === null || c.declared_count === undefined ? null : c.declared_source === "WEB" ? "coord." : "chofer";
  const conciliada = c.reconciliation_status === "APROBADA";
  const pie = <div style={{ ...small, marginTop: 2 }}>{titulo}{c.driver_name ? ` · ${c.driver_name}` : ""}</div>;

  if (c.declared_count !== null && c.declared_count !== undefined) {
    const contenido = (
      <>
        <b>{c.declared_count}</b> <span style={small}>{quien}</span>
        {conciliada ? <span style={{ ...small, color: "var(--success)" }}> · ✓ conciliada</span> : c.reconciliation_status === "DIFERENCIA" ? <span style={{ ...small, color: warn }}> · ⚠ diferencia</span> : null}
      </>
    );
    return (
      <div>
        {canEdit ? (
          <button type="button" title="Corregir la cantidad" aria-label={`Corregir ${storeName ?? "tienda"} ${titulo}`}
            onClick={() => onCorregir({ routeId: c.route_id as number, stop: { ...c, stop_id: c.stop_id as number }, storeName })}
            style={{ background: "transparent", border: "1px dashed var(--border)", borderRadius: 8, padding: "4px 8px", color: "var(--text-primary)", cursor: "pointer", fontSize: 14 }}>
            {contenido}
          </button>
        ) : <span>{contenido}</span>}
        {c.declared_source === "WEB" && c.declarado_chofer !== null && c.declarado_chofer !== undefined ? <div style={{ ...small, color: warn }}>el chofer dijo {c.declarado_chofer}</div> : null}
        {pie}
      </div>
    );
  }

  if (!canEdit) return <div><span style={small}>Sin informar</span>{pie}</div>;

  const n = Number(valor);
  const valido = valor.trim() !== "" && Number.isInteger(n) && n >= 0;
  const declarar = async () => {
    if (!valido || busy || enviado.current === valor) return;
    enviado.current = valor;
    setBusy(true); setErr(null);
    try {
      await req(`/v2/routes/${c.route_id}/stops/${c.stop_id}/declare-count`, { method: "PUT", body: JSON.stringify({ count: n, expected_count: null }) });
      onChanged();
    } catch (e: any) {
      enviado.current = null;
      setErr(e.message);
      onChanged();
    } finally { setBusy(false); }
  };
  return (
    <div>
      <input type="number" min={0} inputMode="numeric" data-planilla={col} style={inputStyle} value={valor} disabled={busy}
        aria-label={`Cantidad de ${storeName ?? "la tienda"} · ${titulo}`}
        onChange={(e) => { setValor(e.target.value); setErr(null); }}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); const el = e.currentTarget; declarar(); bajar(el); } }}
        onBlur={() => { if (valido) declarar(); }} />
      {err ? <div style={{ ...small, color: "var(--danger)", maxWidth: 220 }}>{err}</div> : null}
      {pie}
    </div>
  );
}

export function PlanillaView({ grupos, canEdit, req, onChanged, onOpenStore }: {
  grupos: PlanillaGrupo[]; canEdit: boolean; req: Req; onChanged: () => void; onOpenStore: (storeId: number) => void;
}) {
  const [abierta, setAbierta] = useState<Abierta | null>(null);
  const tiendas = grupos.flatMap((g) => g.tiendas);
  const columnas = Math.max(1, ...tiendas.map((t) => t.pasadas.length));
  const hayAgrega = tiendas.some((t) => t.agrega.length > 0);
  const totalCols = 1 + columnas + (hayAgrega ? 1 : 0) + 4;
  const completos = tiendas.filter((t) => t.completo).length;

  const fila = (t: TiendaPasadas) => {
    const e = ESTADO_PASADAS[t.estado];
    return (
      <tr key={t.store_id} aria-label={`Planilla ${t.store_name ?? t.store_id}`}>
        <td style={td}>
          <b>{t.store_name ?? `Tienda ${t.store_id}`}</b>
          {t.cliente && grupos[0]?.por !== "cliente" ? <span style={small}> · {t.cliente}</span> : null}
          {t.esperadas > 0 ? <span style={small}> · {t.con_colecta} de {t.esperadas} pasada{t.esperadas === 1 ? "" : "s"}</span> : null}
          {t.avisos.length ? (
            <ul style={{ margin: "4px 0 0", paddingLeft: 16, fontSize: 12, color: t.estado === "FALTA_PASADA" ? "var(--danger)" : warn }}>
              {t.avisos.map((a) => <li key={a}>{a}</li>)}
            </ul>
          ) : null}
        </td>
        {Array.from({ length: columnas }, (_, i) => {
          const p: PasadaEsperada | undefined = t.pasadas[i];
          return (
            <td key={i} style={td}>
              {p ? <Celda c={p} col={`p${i}`} titulo={`${hhmm(p.departure_time)} · ${p.template_name}`} storeName={t.store_name} canEdit={canEdit} req={req} onChanged={onChanged} onCorregir={setAbierta} />
                : <span style={small}>—</span>}
            </td>
          );
        })}
        {hayAgrega ? (
          <td style={td}>
            {t.agrega.length ? t.agrega.map((a: PasadaAgrega, k) => (
              <div key={a.stop_id ?? k} style={{ marginBottom: k < t.agrega.length - 1 ? 8 : 0 }}>
                <Celda c={a} col={`a${k}`} titulo={`${a.departure_time ? `${hhmm(a.departure_time)} · ` : ""}${a.nombre}`} storeName={t.store_name} canEdit={canEdit} req={req} onChanged={onChanged} onCorregir={setAbierta} />
              </div>
            )) : <span style={small}>—</span>}
          </td>
        ) : null}
        <td style={num}><b>{fmt(t.declarado)}</b></td>
        <td style={num}>{fmt(t.current_total)}</td>
        <td style={{ ...num, color: t.remanente > 0 ? warn : t.remanente < 0 ? "var(--danger)" : undefined }}>{fmt(t.remanente)}</td>
        <td style={td}>
          <span style={pill(TONO[e.tono])}>{t.completo ? "✓ " : ""}{e.label}</span>
          <div style={{ marginTop: 6 }}><Button variant="secondary" onClick={() => onOpenStore(t.store_id)}>Ver tienda</Button></div>
        </td>
      </tr>
    );
  };

  return (
    <div style={{ overflowX: "auto" }}>
      <p style={{ ...small, margin: "0 0 8px" }}>
        Una fila por tienda y una columna por pasada, agrupadas {grupos[0]?.por === "cliente" ? "por cliente" : grupos[0]?.por === "grupo" ? "por el grupo de su primera colecta" : "por el chofer de su primera pasada"}, con el subtotal de cada grupo. Las pasadas esperadas salen de las colectas
        habituales; las eventuales van en «Agrega». Escribí la cantidad y Enter para pasar a la fila siguiente; una cantidad ya cargada se corrige
        tocándola. Un cliente queda <b>completo</b> con todas sus pasadas declaradas y conciliadas y el remanente en 0.
        {tiendas.length ? <> · <b>{completos} de {tiendas.length}</b> completos.</> : null}
        {!canEdit ? <> Las cantidades se cargan el mismo día de la colecta (o después), con permiso de coordinación.</> : null}
      </p>
      <table style={table}>
        <thead><tr>
          <th style={th}>{grupos[0]?.por === "cliente" ? "Tienda" : "Cliente"}</th>
          {Array.from({ length: columnas }, (_, i) => <th key={i} style={th}>{i + 1}ª pasada</th>)}
          {hayAgrega ? <th style={th}>Agrega</th> : null}
          <th style={{ ...th, textAlign: "right" }}>Total</th>
          <th style={{ ...th, textAlign: "right" }}>Current</th>
          <th style={{ ...th, textAlign: "right" }} title="Current − conciliado, por cantidad">Remanente</th>
          <th style={th}>Estado</th>
        </tr></thead>
        <tbody>
          {grupos.length === 0 ? <tr><td style={td} colSpan={totalCols}><span style={small}>Ningún cliente coincide.</span></td></tr> : null}
          {grupos.map((g) => (
            <React.Fragment key={g.key}>
              <tr aria-label={`${POR_LABEL[g.por]} ${g.titulo}`}>
                <td colSpan={1 + columnas + (hayAgrega ? 1 : 0)} style={{ ...td, background: "rgba(255,255,255,0.04)", fontWeight: 700 }}>
                  {g.titulo} <span style={small}>· {g.tiendas.length} {g.por === "cliente" ? "tienda" : "cliente"}{g.tiendas.length === 1 ? "" : "s"} · {g.completos} completo{g.completos === 1 ? "" : "s"}</span>
                </td>
                <td style={{ ...num, background: "rgba(255,255,255,0.04)", fontWeight: 700 }} title="Subtotal declarado">{fmt(g.declarado)}</td>
                <td style={{ ...num, background: "rgba(255,255,255,0.04)", fontWeight: 700 }} title="Subtotal de Current">{fmt(g.current)}</td>
                <td style={{ ...num, background: "rgba(255,255,255,0.04)", fontWeight: 700, color: g.remanente > 0 ? warn : g.remanente < 0 ? "var(--danger)" : undefined }} title="Subtotal del remanente">{fmt(g.remanente)}</td>
                <td style={{ ...td, background: "rgba(255,255,255,0.04)" }} />
              </tr>
              {g.tiendas.map(fila)}
            </React.Fragment>
          ))}
        </tbody>
      </table>
      {abierta ? (
        <CorregirDeclaracionModal routeId={abierta.routeId} stop={{ ...abierta.stop, store_name: abierta.storeName, declared_count: abierta.stop.declared_count ?? null }}
          req={req} onDone={onChanged} onClose={() => setAbierta(null)} />
      ) : null}
    </div>
  );
}

export default PlanillaView;
