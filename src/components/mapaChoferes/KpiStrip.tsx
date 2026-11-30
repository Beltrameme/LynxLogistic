// Los números de arriba de Choferes en vivo.
import React from "react";
import { ATRASO_MIN, ResumenChoferes, SIN_SENAL_MIN, TURBO } from "../../lib/liveDrivers";
import { kpiStyle, smallMutedStyle } from "./styles";

const colorSi = (n: number, color: string) => (n ? color : "var(--text-primary)");

export default function KpiStrip({ resumen, actualizado, refrescoSeg }: { resumen: ResumenChoferes; actualizado: Date | null; refrescoSeg: number }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "14px", marginTop: "18px" }}>
      <div><div style={smallMutedStyle}>En la calle, reportando</div><div style={{ ...kpiStyle, color: "var(--success)" }}>{resumen.enCalle}</div></div>
      <div><div style={smallMutedStyle}>Sin señal hace más de {SIN_SENAL_MIN} min</div><div style={{ ...kpiStyle, color: colorSi(resumen.sinSenal, "var(--danger)") }}>{resumen.sinSenal}</div></div>
      <div><div style={smallMutedStyle}>Reportando con atraso (más de {ATRASO_MIN} min)</div><div style={{ ...kpiStyle, color: colorSi(resumen.atrasados, "var(--warning, #d29922)") }}>{resumen.atrasados}</div></div>
      <div><div style={smallMutedStyle}>Llevando un turbo</div><div style={{ ...kpiStyle, color: colorSi(resumen.conTurbo, TURBO) }}>{resumen.conTurbo}</div>{resumen.turboSinSenal ? <div style={{ ...smallMutedStyle, color: "var(--danger)" }}>{resumen.turboSinSenal} sin señal</div> : null}</div>
      <div><div style={smallMutedStyle}>Con la app sin permiso de fondo</div><div style={{ ...kpiStyle, color: colorSi(resumen.foregroundOnly, "var(--warning, #d29922)") }}>{resumen.foregroundOnly}</div></div>
      <div><div style={smallMutedStyle}>Actualizado</div><div style={{ ...kpiStyle, fontSize: "18px" }}>{actualizado ? actualizado.toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—"}</div><div style={smallMutedStyle}>cada {refrescoSeg} s</div></div>
    </div>
  );
}
