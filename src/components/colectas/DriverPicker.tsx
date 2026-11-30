// Elegir chofer escribiendo (27-nov-2026, informe de Lautaro punto 8): con
// cientos de choferes, la lista desplegable obligaba a recorrerla entera. Se
// escribe parte del nombre, del apellido o del usuario (sin importar tildes
// ni mayúsculas) y se elige de la lista, con el mouse o con flechas y Enter.
// La lista se dibuja sobre la página (portal, posición fija) para que no la
// recorte la tabla con scroll horizontal ni el modal.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type PickerDriver = { id: number; username: string; first_name: string | null; last_name: string | null };

const MAX_RESULTADOS = 30;

export const nombreDeChofer = (d: PickerDriver) => [d.first_name, d.last_name].filter(Boolean).join(" ") || d.username;

const sinTildes = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// Cada palabra escrita tiene que aparecer en el nombre, el apellido o el usuario.
export function filtrarChoferes(drivers: PickerDriver[], texto: string): PickerDriver[] {
  const palabras = sinTildes(texto).split(/\s+/).filter(Boolean);
  if (!palabras.length) return drivers;
  return drivers.filter((d) => {
    const pajar = sinTildes([d.first_name, d.last_name, d.username].filter(Boolean).join(" "));
    return palabras.every((p) => pajar.includes(p));
  });
}

type Props = {
  drivers: PickerDriver[];
  value: number | null;
  onChange: (driverId: number | null) => void;
  /** Texto de la opción «sin chofer» (por ejemplo «— se asigna después —»). */
  emptyLabel: string;
  disabled?: boolean;
  /** Muestra el usuario al lado del nombre en la lista (el chofer habitual lo mostraba). */
  showUsername?: boolean;
  ariaLabel?: string;
  style?: React.CSSProperties;
};

type Opcion = { id: number | null; label: string; detail?: string };

export function DriverPicker({ drivers, value, onChange, emptyLabel, disabled, showUsername, ariaLabel = "Chofer", style }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [texto, setTexto] = useState("");
  const [activo, setActivo] = useState(0);
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);

  const elegido = useMemo(() => drivers.find((d) => d.id === value) ?? null, [drivers, value]);
  const opciones: Opcion[] = useMemo(() => {
    const encontrados = filtrarChoferes(drivers, texto).slice(0, MAX_RESULTADOS);
    const lista: Opcion[] = encontrados.map((d) => ({ id: d.id, label: nombreDeChofer(d), detail: showUsername ? d.username : undefined }));
    // «Sin chofer» solo se ofrece sin texto: si se está buscando, lo primero es el chofer.
    return texto.trim() ? lista : [{ id: null, label: emptyLabel }, ...lista];
  }, [drivers, texto, emptyLabel, showUsername]);
  const total = useMemo(() => filtrarChoferes(drivers, texto).length, [drivers, texto]);

  const ubicar = useCallback(() => {
    const r = inputRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 4, left: r.left, width: Math.max(r.width, 240) });
  }, []);

  useLayoutEffect(() => { if (open) ubicar(); }, [open, ubicar]);
  useEffect(() => {
    if (!open) return;
    const cerrarSiAfuera = (e: MouseEvent) => {
      const t = e.target as Node;
      if (inputRef.current?.contains(t) || listRef.current?.contains(t)) return;
      setOpen(false);
      setTexto("");
    };
    window.addEventListener("mousedown", cerrarSiAfuera);
    window.addEventListener("resize", ubicar);
    window.addEventListener("scroll", ubicar, true);
    return () => {
      window.removeEventListener("mousedown", cerrarSiAfuera);
      window.removeEventListener("resize", ubicar);
      window.removeEventListener("scroll", ubicar, true);
    };
  }, [open, ubicar]);

  const abrir = () => { if (disabled) return; setTexto(""); setActivo(0); setOpen(true); };
  const cerrar = () => { setOpen(false); setTexto(""); };
  const elegir = (o: Opcion) => {
    cerrar();
    if (o.id !== value) onChange(o.id);
    inputRef.current?.blur();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "Enter")) { e.preventDefault(); abrir(); return; }
    if (!open) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setActivo((i) => Math.min(i + 1, opciones.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActivo((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); const o = opciones[activo]; if (o) elegir(o); }
    else if (e.key === "Escape") { e.preventDefault(); cerrar(); inputRef.current?.blur(); }
    else if (e.key === "Tab") cerrar();
  };

  const mostrado = open ? texto : elegido ? nombreDeChofer(elegido) : "";

  return (
    <>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-autocomplete="list"
        autoComplete="off"
        disabled={disabled}
        value={mostrado}
        placeholder={open ? "Buscar por nombre o usuario" : emptyLabel}
        onFocus={abrir}
        onClick={() => { if (!open) abrir(); }}
        onChange={(e) => { setTexto(e.target.value); setActivo(0); if (!open) setOpen(true); }}
        onKeyDown={onKeyDown}
        style={{ width: "100%", minHeight: 40, padding: "0 12px", borderRadius: 12, border: "1px solid var(--border)", background: "var(--surface-alt)", color: "var(--text-primary)", ...style }}
      />
      {open && pos
        ? createPortal(
            <div
              ref={listRef}
              role="listbox"
              aria-label={`${ariaLabel}: resultados`}
              style={{ position: "fixed", top: pos.top, left: pos.left, width: pos.width, maxHeight: 280, overflowY: "auto", zIndex: 1000, borderRadius: 12, border: "1px solid var(--border)", background: "var(--surface, #1b1f27)", boxShadow: "0 8px 24px rgba(0,0,0,0.35)", padding: 4 }}
            >
              {opciones.map((o, i) => (
                <div
                  key={o.id ?? "ninguno"}
                  role="option"
                  aria-selected={o.id === value}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => elegir(o)}
                  onMouseEnter={() => setActivo(i)}
                  style={{ padding: "8px 10px", borderRadius: 8, cursor: "pointer", color: o.id === null ? "var(--text-secondary)" : "var(--text-primary)", background: i === activo ? "rgba(79,140,255,0.16)" : "transparent", fontWeight: o.id === value ? 700 : 400 }}
                >
                  {o.label}
                  {o.detail ? <span style={{ fontSize: 12, color: "var(--text-secondary)" }}> · {o.detail}</span> : null}
                </div>
              ))}
              {texto.trim() && total === 0 ? <div style={{ padding: "8px 10px", fontSize: 12, color: "var(--text-secondary)" }}>Ningún chofer coincide con «{texto.trim()}».</div> : null}
              {total > MAX_RESULTADOS ? <div style={{ padding: "6px 10px", fontSize: 12, color: "var(--text-secondary)" }}>Hay {total - MAX_RESULTADOS} más: escribí para achicar la lista.</div> : null}
            </div>,
            document.body
          )
        : null}
    </>
  );
}

export default DriverPicker;
