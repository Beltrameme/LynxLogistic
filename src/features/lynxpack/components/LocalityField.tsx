import { useEffect, useState } from "react";

import { LynxPackField } from "./LynxPackField";
import { fetchLocalities } from "../api";
import { Carrier } from "../types";

type LocalityFieldProps = {
  label: string;
  carrier: Carrier;
  postalCode: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
};

const selectStyle: React.CSSProperties = {
  width: "100%",
  padding: "10px 12px",
  borderRadius: 12,
  border: "1px solid var(--border)",
  background: "var(--surface-alt)",
  color: "var(--text-primary)",
  fontSize: 14,
};

const sinTildes = (texto: string) =>
  texto.normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();

// La localidad de una dirección (auditoría 31-oct, P6c). Con Andreani se
// elige de las localidades del CP en su padrón: escrita a mano, una que no
// existe pasaba el alta, se cobraba y recién fallaba al despachar. Sin padrón
// (Correo, o si no se pudo consultar) se escribe; el servidor la vuelve a
// controlar al crear la orden.
export function LocalityField({ label, carrier, postalCode, value, onChange, placeholder }: LocalityFieldProps) {
  const [opciones, setOpciones] = useState<string[] | null>(null);

  useEffect(() => {
    setOpciones(null);
    if (carrier !== "andreani" || !/\d{4}/.test(postalCode)) return;

    let vivo = true;
    fetchLocalities(postalCode, carrier)
      .then((r) => vivo && setOpciones(r.padron && r.localities.length ? r.localities : null))
      .catch(() => vivo && setOpciones(null));
    return () => {
      vivo = false;
    };
  }, [carrier, postalCode]);

  // Lo ya cargado (un remitente guardado) se ajusta a como lo escribe el
  // padrón si es la misma localidad.
  useEffect(() => {
    if (!opciones || !value || opciones.includes(value)) return;
    const igual = opciones.find((o) => sinTildes(o) === sinTildes(value));
    if (igual) onChange(igual);
  }, [opciones, value, onChange]);

  if (!opciones) {
    return <LynxPackField label={label} value={value} onChange={onChange} placeholder={placeholder} />;
  }

  return (
    <label style={{ display: "grid", gap: 6 }}>
      <span style={{ color: "var(--text-secondary)", fontSize: 13, fontWeight: 600 }}>{label}</span>
      <select value={opciones.includes(value) ? value : ""} onChange={(e) => onChange(e.target.value)} style={selectStyle}>
        <option value="">Elegí la localidad</option>
        {opciones.map((localidad) => (
          <option key={localidad} value={localidad}>
            {localidad}
          </option>
        ))}
      </select>
    </label>
  );
}
