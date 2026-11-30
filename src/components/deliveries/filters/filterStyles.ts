// Estilos de los controles de filtro (panel de Lista de envíos y
// MultiSelectFilter). Solo tokens del tema (--surface, --border, --primary…),
// así respetan modo oscuro y claro. Se inyectan una sola vez en <head>.

import { useEffect } from "react";

const STYLE_ID = "lx-filters-css";

export const FILTERS_CSS = `
/* position + z-index: el panel es su propio contexto de apilado y queda por
   encima de la tabla, así un menú abierto (z-index 60 adentro) tapa todo lo
   que viene después, incluida la Card de la tabla (que tiene backdrop-filter
   y arma su propio contexto). */
.lx-f-panel {
  position: relative;
  z-index: 5;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  padding: 14px 16px 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.lx-f-grid {
  display: grid;
  grid-template-columns: repeat(12, minmax(0, 1fr));
  gap: 10px 12px;
  align-items: end;
}
.lx-f-span-2 { grid-column: span 2; }
.lx-f-span-3 { grid-column: span 3; }
.lx-f-span-4 { grid-column: span 4; }
.lx-f-span-6 { grid-column: span 6; }
.lx-f-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; position: relative; }
.lx-f-label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lx-f-control {
  box-sizing: border-box;
  width: 100%;
  height: 38px;
  min-height: 38px;
  padding: 0 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text-primary);
  font-size: 13px;
  font-family: inherit;
  outline: none;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
.lx-f-control::placeholder { color: var(--text-secondary); opacity: 0.8; }
.lx-f-control:hover:not(:disabled) { border-color: color-mix(in srgb, var(--primary) 45%, var(--border)); }
.lx-f-control:focus, .lx-f-control:focus-within, .lx-f-control.is-open {
  border-color: var(--primary);
  box-shadow: 0 0 0 3px var(--primary-soft);
}
.lx-f-control:disabled, .lx-f-control.is-disabled { opacity: 0.5; cursor: not-allowed; }
.lx-f-control.is-invalid { border-color: var(--danger); }
select.lx-f-control { cursor: pointer; padding-right: 6px; }
/* Lista nativa de los <select>: opaca y con el contraste del tema. */
select.lx-f-control option { background-color: var(--surface-alt); color: var(--text-primary); }

/* Botón de actualizar (ícono) */
.lx-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.lx-icon-btn:hover:not(:disabled) { background: var(--surface-alt); color: var(--text-primary); }
.lx-icon-btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.lx-icon-btn:disabled { cursor: progress; }
.lx-icon-btn.is-spinning svg { animation: lx-spin 0.9s linear infinite; }
@keyframes lx-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .lx-icon-btn.is-spinning svg { animation-duration: 2.4s; } }
input[type="date"].lx-f-control { color-scheme: inherit; }

/* Input con selector de coincidencia pegado (Tracking, ID ML) */
.lx-f-joined { display: flex; min-width: 0; }
.lx-f-joined > select.lx-f-control {
  width: auto;
  flex: 0 0 auto;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
  border-right: none;
  color: var(--text-secondary);
}
.lx-f-joined > input.lx-f-control {
  flex: 1 1 auto;
  min-width: 0;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

/* Segmentado (Asignado) */
.lx-f-seg {
  display: flex;
  height: 38px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-alt);
  padding: 3px;
  gap: 2px;
}
.lx-f-seg button {
  flex: 1 1 0;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
}
.lx-f-seg button[aria-checked="true"] { background: var(--primary-soft); color: var(--text-primary); }
.lx-f-seg button:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }

/* ---------- MultiSelectFilter ---------- */
.lx-ms-control {
  display: flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  padding: 0 6px 0 8px;
  overflow: hidden;
  user-select: none;
}
.lx-ms-placeholder { color: var(--text-secondary); opacity: 0.8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 auto; }
.lx-ms-chips { display: flex; gap: 4px; flex: 1 1 auto; min-width: 0; overflow: hidden; }
.lx-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 160px;
  height: 24px;
  padding: 0 4px 0 8px;
  border-radius: 999px;
  background: var(--primary-soft);
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  flex: 0 1 auto;
  min-width: 0;
}
.lx-chip > span { overflow: hidden; text-overflow: ellipsis; }
.lx-chip-x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex: 0 0 18px;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 0;
}
.lx-chip-x:hover { background: color-mix(in srgb, var(--text-primary) 12%, transparent); color: var(--text-primary); }
.lx-chip-x:focus-visible { outline: 2px solid var(--primary); }
.lx-chip.is-more { padding: 0 8px; background: transparent; border: 1px solid var(--border); color: var(--text-secondary); flex: 0 0 auto; }
.lx-ms-clear, .lx-ms-caret { flex: 0 0 auto; color: var(--text-secondary); }
.lx-ms-caret { font-size: 10px; padding: 0 2px; }
/* Menú abierto: fondo OPACO. --surface es translúcido (efecto vidrio de los
   paneles cerrados) y dejaba ver los campos de atrás; --surface-alt es el
   token sólido del tema (#1A1C21 oscuro / #FFFFFF claro). */
.lx-ms-pop {
  position: absolute;
  z-index: 60;
  left: 0;
  min-width: 100%;
  width: max(100%, 300px);
  max-width: min(420px, calc(100vw - 32px));
  border: 1px solid var(--border);
  border-radius: 12px;
  background-color: var(--surface-alt);
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  isolation: isolate;
}
.lx-ms-pop.is-down { top: calc(100% + 6px); }
.lx-ms-pop.is-up { bottom: calc(100% + 6px); }
.lx-ms-pop.is-right { left: auto; right: 0; }
.lx-ms-search { padding: 8px; border-bottom: 1px solid var(--border); }
/* El buscador sobre el fondo del menú: el fondo de la app (también sólido)
   para que se distinga del menú. */
.lx-ms-search .lx-f-control { background-color: var(--background); }
.lx-ms-list { max-height: 260px; overflow-y: auto; padding: 4px; margin: 0; list-style: none; }
.lx-ms-option {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 13px;
  color: var(--text-primary);
  cursor: pointer;
}
/* Resaltado opaco: mezcla de dos tokens sólidos. */
.lx-ms-option.is-active { background-color: color-mix(in srgb, var(--text-primary) 8%, var(--surface-alt)); }
.lx-ms-option[aria-selected="true"] { font-weight: 600; }
.lx-ms-check {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  border-radius: 4px;
  border: 1px solid var(--border);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: var(--surface-alt);
}
.lx-ms-option[aria-selected="true"] .lx-ms-check { background: var(--primary); border-color: var(--primary); }
.lx-ms-hint { margin-left: auto; color: var(--text-secondary); font-size: 12px; font-weight: 400; }
.lx-ms-empty { padding: 14px 10px; color: var(--text-secondary); font-size: 13px; }
.lx-ms-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  color: var(--text-secondary);
}

/* ---------- Botones y pie del panel ---------- */
.lx-f-btn {
  height: 38px;
  padding: 0 14px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease;
}
.lx-f-btn:hover:not(:disabled) { background: var(--surface-alt); }
.lx-f-btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.lx-f-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.lx-f-btn.is-primary { background: var(--primary); border-color: var(--primary); color: #fff; }
.lx-f-btn.is-primary:hover:not(:disabled) { background: var(--primary); filter: brightness(1.08); }
.lx-f-btn.is-link { border: none; padding: 0 6px; height: auto; color: var(--text-secondary); font-weight: 600; }
.lx-f-btn.is-link:hover:not(:disabled) { background: transparent; color: var(--text-primary); }
.lx-f-btn.is-small { height: 28px; padding: 0 10px; font-size: 12px; }

.lx-f-advanced-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  cursor: pointer;
  padding: 2px 0;
  font-family: inherit;
}
.lx-f-advanced-toggle:hover { color: var(--text-primary); }
.lx-f-advanced-toggle:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; border-radius: 4px; }
.lx-f-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--primary-soft);
  color: var(--text-primary);
  font-size: 11px;
  letter-spacing: 0;
}
.lx-f-divider { border: none; border-top: 1px solid var(--border); margin: 0; }
.lx-f-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  flex-wrap: wrap;
}
.lx-f-active { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; flex: 1 1 360px; }
.lx-f-active .lx-chip { max-width: 360px; }
.lx-f-active-label { font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-secondary); margin-right: 2px; }
.lx-f-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.lx-f-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--warning) 45%, var(--border));
  background: color-mix(in srgb, var(--warning) 10%, transparent);
  color: var(--text-primary);
  font-size: 13px;
}
.lx-f-notice.is-error {
  border-color: color-mix(in srgb, var(--danger) 45%, var(--border));
  background: color-mix(in srgb, var(--danger) 10%, transparent);
}
.lx-f-pending { font-size: 12px; color: var(--text-secondary); }

@media (max-width: 1280px) {
  .lx-f-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .lx-f-span-2 { grid-column: span 2; }
  .lx-f-span-3, .lx-f-span-4, .lx-f-span-6 { grid-column: span 3; }
}
@media (max-width: 760px) {
  .lx-f-panel { padding: 12px; }
  .lx-f-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .lx-f-span-2 { grid-column: span 1; }
  .lx-f-span-3, .lx-f-span-4, .lx-f-span-6 { grid-column: span 2; }
  .lx-f-actions { width: 100%; }
  .lx-f-actions .lx-f-btn:not(.is-link) { flex: 1 1 auto; }
}
`;

export function useFilterStyles() {
  useEffect(() => {
    if (typeof document === "undefined") return;
    const existing = document.getElementById(STYLE_ID);
    if (existing) {
      // Recarga en caliente (desarrollo): el CSS pudo cambiar.
      if (existing.textContent !== FILTERS_CSS) existing.textContent = FILTERS_CSS;
      return;
    }
    const el = document.createElement("style");
    el.id = STYLE_ID;
    el.textContent = FILTERS_CSS;
    document.head.appendChild(el);
  }, []);
}
