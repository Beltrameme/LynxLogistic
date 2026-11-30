// Panel de filtros de Lista de envíos. Solo presentación: el borrador, lo
// aplicado y las reglas viven en la página (Deliveries.tsx) y en
// deliveryFilters.ts.
//
// Distribución (escritorio, grilla de 12):
//   1. Tipo de fecha · Desde · Hasta (+ Hoy) · Estado Lynx · Estado proveedor
//   2. Tiendas · Tracking (coincidencia) · ID ML (coincidencia)
//   3. Asignado (Todos/Sí/No) · Chofer (solo con Sí) · Búsqueda global
//   ▸ Avanzados (plegable): Origen · Tipo envío · Turbo · Logística inversa ·
//     Localidad · CP · Destinatario · Dirección · Observaciones
//   Pie: filtros aplicados (chips) · Limpiar · Descargar CSV
//
// Las fechas y los filtros principales quedan siempre a la vista; la sección
// avanzada muestra cuántos filtros tiene cargados cuando está cerrada.
//
// No hay botón «Filtrar»: cada cambio se informa con onChange(next, mode).
// Selectores y multiselect → "now"; textos y fechas → "debounced" (Enter
// aplica ya, onFlush). Quién aplica y cuándo lo decide useDeliveryFilters.
//
// Autocompletado: los textos son filtros, no formularios de domicilio. Se
// apaga el autocompletado del navegador (autoComplete="off" en cada campo) y
// los nombres de los campos son neutros (f-dir, f-cp…), así las heurísticas
// de dirección/CP del navegador tienen menos de dónde agarrarse. También se
// les pide a los gestores de contraseñas que los ignoren. No se usan trucos
// frágiles (readonly al enfocar, campos señuelo) que rompen la accesibilidad.

import React, { useId, useState } from "react";
import MultiSelectFilter, { MultiSelectOption } from "./MultiSelectFilter";
import { useFilterStyles } from "./filterStyles";
import {
  advancedActiveCount,
  ASSIGNED_LABEL,
  AssignedFilter,
  DATE_TYPE_LABEL,
  DATE_TYPES,
  DateType,
  DeliveryFilters,
  FilterChip,
  MATCH_MODE_LABEL,
  MatchMode,
  setAssigned,
} from "./deliveryFilters";
import { REVERSE_KIND_LABEL } from "../deliveryStatus";
import type { UpdateMode } from "./useDeliveryFilters";

export type DeliveryFilterOptions = {
  opsStatuses: MultiSelectOption[];
  providerStatuses: MultiSelectOption[];
  stores: MultiSelectOption[];
  drivers: MultiSelectOption[];
  origenes: string[];
  tiposEnvio: string[];
};

export type FilterNotice = { kind: "invalid" | "confirm"; message: string } | null;

export type DeliveryFiltersPanelProps = {
  draft: DeliveryFilters;
  onChange: (next: DeliveryFilters, mode: UpdateMode) => void;
  onFlush: () => void;
  // Hay un cambio esperando el debounce, o una consulta en curso.
  busy?: boolean;
  chips: FilterChip[];
  options: DeliveryFilterOptions;
  notice: FilterNotice;
  exportDisabled?: boolean;
  onConfirmNotice: () => void;
  onDismissNotice: () => void;
  onRemoveChip: (chip: FilterChip) => void;
  onToday: () => void;
  onClear: () => void;
  onExport: () => void;
};

const MATCH_MODES = Object.keys(MATCH_MODE_LABEL) as MatchMode[];

// Atributos para que el navegador (y los gestores de contraseñas) no
// ofrezcan direcciones, localidades ni CP guardados en un campo de filtro.
export const NO_AUTOFILL = {
  autoComplete: "off",
  autoCorrect: "off",
  autoCapitalize: "off",
  spellCheck: false,
  "data-lpignore": "true",
  "data-1p-ignore": "true",
  "data-form-type": "other",
} as const;
const ASSIGNED_VALUES: AssignedFilter[] = ["all", "yes", "no"];

function TextField({
  label,
  value,
  placeholder,
  onChange,
  className = "lx-f-span-2",
  type = "text",
  invalid = false,
  extra,
  name,
  inputMode,
  onEnter,
}: {
  label: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  className?: string;
  type?: string;
  invalid?: boolean;
  extra?: React.ReactNode;
  name: string;
  inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
  onEnter?: () => void;
}) {
  const id = useId();
  return (
    <div className={`lx-f-field ${className}`}>
      <span style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 6 }}>
        <label className="lx-f-label" htmlFor={id}>
          {label}
        </label>
        {extra}
      </span>
      <input
        id={id}
        name={name}
        type={type}
        inputMode={inputMode}
        className={`lx-f-control${invalid ? " is-invalid" : ""}`}
        value={value}
        placeholder={placeholder}
        aria-invalid={invalid || undefined}
        {...NO_AUTOFILL}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && onEnter) {
            event.preventDefault();
            onEnter();
          }
        }}
      />
    </div>
  );
}

function SelectField({
  label,
  value,
  onChange,
  options,
  className = "lx-f-span-2",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  className?: string;
}) {
  const id = useId();
  return (
    <div className={`lx-f-field ${className}`}>
      <label className="lx-f-label" htmlFor={id}>
        {label}
      </label>
      <select id={id} className="lx-f-control" value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

// Buscador con selector de coincidencia pegado (Contiene / Exacto / Empieza con).
function MatchField({
  label,
  value,
  mode,
  placeholder,
  onChange,
  onEnter,
  name,
  className = "lx-f-span-4",
}: {
  label: string;
  value: string;
  mode: MatchMode;
  placeholder?: string;
  // Cambiar el modo aplica ya; escribir, con debounce.
  onChange: (value: string, mode: MatchMode, updateMode: UpdateMode) => void;
  onEnter: () => void;
  name: string;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={`lx-f-field ${className}`}>
      <label className="lx-f-label" htmlFor={id}>
        {label}
      </label>
      <div className="lx-f-joined">
        <select
          className="lx-f-control"
          aria-label={`Coincidencia de ${label}`}
          value={mode}
          onChange={(event) => onChange(value, event.target.value as MatchMode, "now")}
        >
          {MATCH_MODES.map((m) => (
            <option key={m} value={m}>
              {MATCH_MODE_LABEL[m]}
            </option>
          ))}
        </select>
        <input
          id={id}
          name={name}
          className="lx-f-control"
          value={value}
          placeholder={placeholder}
          {...NO_AUTOFILL}
          onChange={(event) => onChange(event.target.value, mode, "debounced")}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onEnter();
            }
          }}
        />
      </div>
    </div>
  );
}

const all = (label = "Todos") => ({ value: "", label });

export default function DeliveryFiltersPanel({
  draft,
  onChange,
  onFlush,
  busy = false,
  chips,
  options,
  notice,
  exportDisabled = false,
  onConfirmNotice,
  onDismissNotice,
  onRemoveChip,
  onToday,
  onClear,
  onExport,
}: DeliveryFiltersPanelProps) {
  useFilterStyles();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedId = useId();
  const assignedLabelId = useId();

  // Selectores: al instante. Textos y fechas: con debounce.
  const set = <K extends keyof DeliveryFilters>(key: K, value: DeliveryFilters[K]) => onChange({ ...draft, [key]: value }, "now");
  const type = <K extends keyof DeliveryFilters>(key: K, value: DeliveryFilters[K]) =>
    onChange({ ...draft, [key]: value }, "debounced");
  const advancedCount = advancedActiveCount(draft);
  const datesInvalid = Boolean(draft.dateFrom && draft.dateTo && draft.dateFrom > draft.dateTo);

  return (
    <section className="lx-f-panel" role="search" aria-label="Filtros de envíos">
      <div className="lx-f-grid">
        {/* Fila 1: fechas y estados */}
        <SelectField
          label="Tipo de fecha"
          value={draft.dateType}
          onChange={(v) => set("dateType", v as DateType)}
          options={DATE_TYPES.map((t) => ({ value: t, label: DATE_TYPE_LABEL[t] }))}
        />
        <TextField
          label="Desde"
          name="f-desde"
          type="date"
          value={draft.dateFrom}
          invalid={datesInvalid}
          onChange={(v) => type("dateFrom", v)}
          onEnter={onFlush}
        />
        <TextField
          label="Hasta"
          name="f-hasta"
          type="date"
          value={draft.dateTo}
          invalid={datesInvalid}
          onChange={(v) => type("dateTo", v)}
          onEnter={onFlush}
          extra={
            <button type="button" className="lx-f-btn is-link" style={{ fontSize: 11 }} onClick={onToday}>
              Hoy
            </button>
          }
        />
        <MultiSelectFilter
          className="lx-f-span-3"
          label="Estado Lynx"
          options={options.opsStatuses}
          selected={draft.opsStatuses}
          onChange={(v) => set("opsStatuses", v)}
          searchPlaceholder="Buscar estado…"
        />
        <MultiSelectFilter
          className="lx-f-span-3"
          label="Estado proveedor"
          options={options.providerStatuses}
          selected={draft.providerStatuses}
          onChange={(v) => set("providerStatuses", v)}
          searchPlaceholder="Buscar estado…"
        />

        {/* Fila 2: tiendas e identificadores */}
        <MultiSelectFilter
          className="lx-f-span-4"
          label="Tiendas"
          options={options.stores}
          selected={draft.storeIds}
          onChange={(v) => set("storeIds", v)}
          placeholder="Todas"
          searchPlaceholder="Buscar tienda…"
        />
        <MatchField
          label="Tracking"
          value={draft.tracking}
          mode={draft.trackingMode}
          name="f-trk"
          placeholder="Número de tracking"
          onEnter={onFlush}
          onChange={(value, mode, how) => onChange({ ...draft, tracking: value, trackingMode: mode }, how)}
        />
        <MatchField
          label="ID Mercado Libre"
          value={draft.mlId}
          mode={draft.mlIdMode}
          name="f-ml"
          placeholder="ID de venta"
          onEnter={onFlush}
          onChange={(value, mode, how) => onChange({ ...draft, mlId: value, mlIdMode: mode }, how)}
        />

        {/* Fila 3: asignación y búsqueda */}
        <div className="lx-f-field lx-f-span-3">
          <span className="lx-f-label" id={assignedLabelId}>
            Asignado
          </span>
          <div className="lx-f-seg" role="radiogroup" aria-labelledby={assignedLabelId}>
            {ASSIGNED_VALUES.map((v) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={draft.assigned === v}
                onClick={() => onChange(setAssigned(draft, v), "now")}
              >
                {ASSIGNED_LABEL[v]}
              </button>
            ))}
          </div>
        </div>
        <MultiSelectFilter
          className="lx-f-span-3"
          label="Chofer"
          options={options.drivers}
          selected={draft.driverIds}
          onChange={(v) => set("driverIds", v)}
          disabled={draft.assigned !== "yes"}
          placeholder={draft.assigned === "yes" ? "Cualquier chofer" : "Elegí «Sí» en Asignado"}
          searchPlaceholder="Buscar chofer…"
        />
        <TextField
          className="lx-f-span-6"
          label="Búsqueda global"
          name="f-q"
          value={draft.search}
          placeholder="Tracking, tienda, comprador, dirección, chofer…"
          onEnter={onFlush}
          onChange={(v) => type("search", v)}
        />
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <button
          type="button"
          className="lx-f-advanced-toggle"
          aria-expanded={advancedOpen}
          aria-controls={advancedId}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          <span aria-hidden="true">{advancedOpen ? "▾" : "▸"}</span>
          Filtros avanzados
          {advancedCount ? (
            <span className="lx-f-count" aria-label={`${advancedCount} activos`}>
              {advancedCount}
            </span>
          ) : null}
        </button>
        <hr className="lx-f-divider" style={{ flex: 1 }} />
      </div>

      {advancedOpen ? (
        <div className="lx-f-grid" id={advancedId}>
          <SelectField
            label="Origen"
            value={draft.origen}
            onChange={(v) => set("origen", v)}
            options={[all(), ...options.origenes.map((o) => ({ value: o, label: o }))]}
          />
          <SelectField
            label="Tipo de envío"
            value={draft.tipoEnvio}
            onChange={(v) => set("tipoEnvio", v)}
            options={[all(), ...options.tiposEnvio.map((o) => ({ value: o, label: o }))]}
          />
          <SelectField
            label="Turbo"
            value={draft.turbo}
            onChange={(v) => set("turbo", v as DeliveryFilters["turbo"])}
            options={[all(), { value: "yes", label: "Sí" }, { value: "no", label: "No" }]}
          />
          <SelectField
            label="Logística inversa"
            value={draft.reverse}
            onChange={(v) => set("reverse", v)}
            options={[
              all(),
              { value: "any", label: "Con solicitud" },
              { value: "none", label: "Sin solicitud" },
              ...Object.entries(REVERSE_KIND_LABEL).map(([value, label]) => ({ value, label })),
            ]}
          />
          <TextField
            label="Localidad"
            name="f-loc"
            value={draft.localidad}
            placeholder="Localidad"
            onEnter={onFlush}
            onChange={(v) => type("localidad", v)}
          />
          {/* Texto libre (no numérico): hay CP con letras (CPA). */}
          <TextField
            label="Código postal"
            name="f-cp"
            inputMode="text"
            value={draft.codigoPostal}
            placeholder="CP"
            onEnter={onFlush}
            onChange={(v) => type("codigoPostal", v)}
          />
          <TextField
            className="lx-f-span-3"
            label="Destinatario"
            name="f-dest"
            value={draft.destinatario}
            placeholder="Nombre del destinatario"
            onEnter={onFlush}
            onChange={(v) => type("destinatario", v)}
          />
          <TextField
            className="lx-f-span-3"
            label="Dirección"
            name="f-dir"
            value={draft.direccion}
            placeholder="Calle, número…"
            onEnter={onFlush}
            onChange={(v) => type("direccion", v)}
          />
          <TextField
            className="lx-f-span-6"
            label="Observaciones"
            name="f-obs"
            value={draft.observaciones}
            placeholder="Comentario de destino o notas"
            onEnter={onFlush}
            onChange={(v) => type("observaciones", v)}
          />
        </div>
      ) : null}

      {notice ? (
        <div className={`lx-f-notice${notice.kind === "invalid" ? " is-error" : ""}`} role={notice.kind === "invalid" ? "alert" : "status"}>
          <span>{notice.message}</span>
          <span style={{ display: "flex", gap: 8 }}>
            {notice.kind === "confirm" ? (
              <>
                <button type="button" className="lx-f-btn is-small" onClick={onDismissNotice}>
                  Cancelar
                </button>
                <button type="button" className="lx-f-btn is-small is-primary" onClick={onConfirmNotice}>
                  Consultar igual
                </button>
              </>
            ) : (
              <button type="button" className="lx-f-btn is-small" onClick={onDismissNotice}>
                Entendido
              </button>
            )}
          </span>
        </div>
      ) : null}

      <div className="lx-f-footer">
        <div className="lx-f-active" aria-label="Filtros aplicados">
          <span className="lx-f-active-label">Aplicados</span>
          {chips.map((chip) => (
            <span className="lx-chip" key={chip.key} title={chip.label}>
              <span>{chip.label}</span>
              <button type="button" className="lx-chip-x" aria-label={`Quitar filtro ${chip.label}`} onClick={() => onRemoveChip(chip)}>
                ×
              </button>
            </span>
          ))}
        </div>

        <div className="lx-f-actions">
          <span className="lx-f-pending" aria-live="polite">
            {busy ? "Actualizando…" : ""}
          </span>
          <button type="button" className="lx-f-btn is-link" onClick={onClear}>
            Limpiar filtros
          </button>
          <button type="button" className="lx-f-btn" onClick={onExport} disabled={exportDisabled}>
            Descargar CSV
          </button>
        </div>
      </div>
    </section>
  );
}
