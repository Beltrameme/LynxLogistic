// Selección múltiple con buscador y chips removibles (Estado Lynx, Estado
// proveedor, Tiendas, Choferes…). Solo presentación: recibe las opciones y
// devuelve los valores elegidos; qué significan lo decide quien lo usa.
//
// Comportamiento:
//   · Clic (o Enter / Espacio / ↓) en el campo abre el desplegable con el
//     buscador enfocado. Elegir una opción NO lo cierra.
//   · Lo elegido se mantiene al cambiar la búsqueda (la búsqueda solo filtra
//     lo que se ve).
//   · Teclado: ↑/↓ recorre, Enter marca/desmarca, Backspace con la búsqueda
//     vacía quita el último elegido, Escape cierra y vuelve al campo, Tab sale.
//   · Clic afuera cierra. Si no hay lugar abajo, se abre hacia arriba.
//   · En el campo: chips con ×, «+N» cuando no entran y × para limpiar todo.

import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { useFilterStyles } from "./filterStyles";

export type MultiSelectOption = { value: string; label: string; hint?: string };

export type MultiSelectFilterProps = {
  label: string;
  options: MultiSelectOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  maxChips?: number;
  className?: string;
};

// Búsqueda sin mayúsculas ni tildes («cordoba» encuentra «Córdoba»).
const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

export default function MultiSelectFilter({
  label,
  options,
  selected,
  onChange,
  placeholder = "Todos",
  searchPlaceholder = "Buscar…",
  emptyText = "Sin resultados",
  disabled = false,
  maxChips = 2,
  className = "",
}: MultiSelectFilterProps) {
  useFilterStyles();
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const listId = `${baseId}-list`;
  const optionId = (i: number) => `${baseId}-opt-${i}`;

  const rootRef = useRef<HTMLDivElement>(null);
  const controlRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [placement, setPlacement] = useState({ up: false, right: false });

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const labelOf = useMemo(() => {
    const map = new Map(options.map((o) => [o.value, o.label]));
    return (value: string) => map.get(value) ?? value;
  }, [options]);

  const visible = useMemo(() => {
    const q = fold(query);
    return q ? options.filter((o) => fold(o.label).includes(q)) : options;
  }, [options, query]);

  // El orden de lo elegido sigue el de las opciones; lo que ya no está en la
  // lista (p. ej. una tienda que no vino) se conserva al final.
  const emit = (nextSet: Set<string>) => {
    const known = options.filter((o) => nextSet.has(o.value)).map((o) => o.value);
    const unknown = selected.filter((v) => nextSet.has(v) && !known.includes(v));
    onChange([...known, ...unknown]);
  };

  const toggle = (value: string) => {
    const next = new Set(selectedSet);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    emit(next);
  };
  const remove = (value: string) => {
    const next = new Set(selectedSet);
    next.delete(value);
    emit(next);
  };
  const removeLast = () => {
    if (selected.length) remove(selected[selected.length - 1]);
  };
  const clearAll = () => onChange([]);
  const selectVisible = () => emit(new Set([...selected, ...visible.map((o) => o.value)]));

  const openPopover = () => {
    if (disabled || open) return;
    const rect = controlRef.current?.getBoundingClientRect();
    if (rect && typeof window !== "undefined") {
      const below = window.innerHeight - rect.bottom;
      setPlacement({
        up: below < 340 && rect.top > below,
        right: rect.left + 300 > window.innerWidth - 16,
      });
    }
    setActive(0);
    setOpen(true);
  };

  const close = (returnFocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (returnFocus) controlRef.current?.focus();
  };

  // Al abrir, el foco va al buscador.
  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  // Clic afuera cierra.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // La opción activa queda a la vista al recorrer con el teclado.
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  useEffect(() => {
    if (active > visible.length - 1) setActive(Math.max(0, visible.length - 1));
  }, [visible.length, active]);

  // Si se deshabilita estando abierto, se cierra.
  useEffect(() => {
    if (disabled && open) close(false);
  }, [disabled, open]);

  const onControlKeyDown = (event: React.KeyboardEvent) => {
    if (disabled) return;
    if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
      event.preventDefault();
      openPopover();
    } else if (event.key === "Backspace" || event.key === "Delete") {
      event.preventDefault();
      removeLast();
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      close(true);
    }
  };

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((i) => Math.min(i + 1, Math.max(visible.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const option = visible[active];
      if (option) toggle(option.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Backspace" && !query) {
      removeLast();
    } else if (event.key === "Tab") {
      close(false);
    }
  };

  const chips = selected.slice(0, maxChips);
  const hidden = selected.length - chips.length;
  const allLabels = selected.map(labelOf).join(", ");

  return (
    <div className={`lx-f-field ${className}`} ref={rootRef}>
      <span className="lx-f-label" id={labelId}>
        {label}
      </span>

      <div
        ref={controlRef}
        role="combobox"
        tabIndex={disabled ? -1 : 0}
        aria-labelledby={labelId}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={listId}
        aria-disabled={disabled || undefined}
        title={allLabels || undefined}
        className={`lx-f-control lx-ms-control${open ? " is-open" : ""}${disabled ? " is-disabled" : ""}`}
        onMouseDown={(event) => {
          if (disabled) return;
          // Un clic en el campo alterna abrir/cerrar (no en los × de los chips).
          if ((event.target as HTMLElement).closest("button")) return;
          event.preventDefault();
          if (open) close(true);
          else openPopover();
        }}
        onKeyDown={onControlKeyDown}
      >
        {selected.length ? (
          <span className="lx-ms-chips">
            {chips.map((value) => (
              <span className="lx-chip" key={value}>
                <span>{labelOf(value)}</span>
                <button
                  type="button"
                  tabIndex={-1}
                  className="lx-chip-x"
                  aria-label={`Quitar ${labelOf(value)}`}
                  disabled={disabled}
                  onClick={() => remove(value)}
                >
                  ×
                </button>
              </span>
            ))}
            {hidden > 0 ? (
              <span className="lx-chip is-more" aria-label={`${hidden} más seleccionados`}>
                +{hidden}
              </span>
            ) : null}
          </span>
        ) : (
          <span className="lx-ms-placeholder">{placeholder}</span>
        )}

        {selected.length ? (
          <button
            type="button"
            tabIndex={-1}
            className="lx-chip-x lx-ms-clear"
            aria-label={`Limpiar ${label}`}
            disabled={disabled}
            onClick={clearAll}
          >
            ×
          </button>
        ) : null}
        <span className="lx-ms-caret" aria-hidden="true">
          ▾
        </span>
      </div>

      {open ? (
        <div
          className={`lx-ms-pop ${placement.up ? "is-up" : "is-down"}${placement.right ? " is-right" : ""}`}
        >
          <div className="lx-ms-search">
            <input
              ref={searchRef}
              className="lx-f-control"
              style={{ height: 34, minHeight: 34 }}
              value={query}
              placeholder={searchPlaceholder}
              aria-label={`Buscar en ${label}`}
              aria-controls={listId}
              aria-autocomplete="list"
              name="f-ms-buscar"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore="true"
              aria-activedescendant={visible[active] ? optionId(active) : undefined}
              onChange={(event) => {
                setQuery(event.target.value);
                setActive(0);
              }}
              onKeyDown={onSearchKeyDown}
            />
          </div>

          <ul ref={listRef} className="lx-ms-list" role="listbox" id={listId} aria-labelledby={labelId} aria-multiselectable="true">
            {visible.length ? (
              visible.map((option, index) => {
                const isSelected = selectedSet.has(option.value);
                return (
                  <li
                    key={option.value}
                    id={optionId(index)}
                    data-index={index}
                    role="option"
                    aria-selected={isSelected}
                    className={`lx-ms-option${index === active ? " is-active" : ""}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseMove={() => setActive(index)}
                    onClick={() => toggle(option.value)}
                  >
                    <span className="lx-ms-check" aria-hidden="true">
                      {isSelected ? "✓" : ""}
                    </span>
                    <span>{option.label}</span>
                    {option.hint ? <span className="lx-ms-hint">{option.hint}</span> : null}
                  </li>
                );
              })
            ) : (
              <li className="lx-ms-empty" role="presentation">
                {emptyText}
              </li>
            )}
          </ul>

          <div className="lx-ms-foot">
            <span aria-live="polite">
              {selected.length
                ? `${selected.length} seleccionado${selected.length === 1 ? "" : "s"}`
                : "Ninguno seleccionado"}
            </span>
            <span style={{ display: "flex", gap: 4 }}>
              {query && visible.length ? (
                <button
                  type="button"
                  className="lx-f-btn is-link"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={selectVisible}
                >
                  Elegir visibles
                </button>
              ) : null}
              {selected.length ? (
                <button
                  type="button"
                  className="lx-f-btn is-link"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={clearAll}
                >
                  Limpiar
                </button>
              ) : null}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
