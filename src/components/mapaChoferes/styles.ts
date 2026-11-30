// Estilos de Choferes en vivo (mismo lenguaje que PlantaPage.tsx), compartidos
// por la pantalla y sus partes.
import type React from "react";
import { TURBO } from "../../lib/liveDrivers";

export { smallMutedStyle } from "../ui/pageStyles";

export const kpiStyle: React.CSSProperties = { fontSize: "28px", fontWeight: 800, lineHeight: 1.1, color: "var(--text-primary)", fontVariantNumeric: "tabular-nums" };
export const badge = (color: string): React.CSSProperties => ({ display: "inline-block", padding: "2px 9px", borderRadius: "999px", fontSize: "12px", fontWeight: 600, border: `1px solid ${color}`, color });
export const punto = (color: string): React.CSSProperties => ({ display: "inline-block", width: "10px", height: "10px", borderRadius: "50%", background: color, marginRight: "6px", verticalAlign: "middle" });
export const linkBtnStyle: React.CSSProperties = { background: "none", border: "none", padding: 0, font: "inherit", fontSize: "12px", color: "var(--primary, #4f8cff)", cursor: "pointer", textDecoration: "underline" };
export const filaStyle: React.CSSProperties = { display: "grid", gridTemplateColumns: "14px 1fr auto", gap: "10px", alignItems: "center", padding: "9px 6px", borderBottom: "1px solid var(--border)", cursor: "pointer", borderRadius: "8px" };
// El título de cada fila es un botón (se llega con Tab y se elige con Enter);
// se ve como el texto de antes.
export const filaTituloStyle: React.CSSProperties = { display: "block", width: "100%", background: "none", border: "none", padding: 0, margin: 0, font: "inherit", textAlign: "left", cursor: "pointer", color: "var(--text-primary)", fontSize: "14px", fontWeight: 600 };
export const capaStyle = (on: boolean): React.CSSProperties => ({
  display: "inline-flex", alignItems: "center", gap: "6px", padding: "6px 10px", borderRadius: "999px", cursor: "pointer",
  fontSize: "13px", border: `1px solid ${on ? "var(--primary, #4f8cff)" : "var(--border)"}`, color: "var(--text-primary)",
  background: on ? "var(--primary-soft, rgba(79,140,255,0.12))" : "transparent", userSelect: "none",
});
export const selectStyle: React.CSSProperties = { background: "var(--surface-alt)", color: "var(--text-primary)", border: "1px solid var(--border)", borderRadius: "10px", padding: "6px 8px", font: "inherit", fontSize: "13px" };
export const searchStyle: React.CSSProperties = { ...selectStyle, flex: 1, minWidth: "140px", padding: "7px 10px" };
export const menuStyle: React.CSSProperties = {
  position: "absolute", top: "calc(100% + 6px)", left: 0, zIndex: 1100, minWidth: "280px", padding: "12px",
  borderRadius: "14px", border: "1px solid var(--border)", background: "var(--background)", boxShadow: "0 16px 40px rgba(0,0,0,0.45)",
  display: "flex", flexDirection: "column", gap: "6px",
};
export const fichaStyle: React.CSSProperties = { border: "1px solid var(--primary, #4f8cff)", borderRadius: "12px", padding: "10px 12px", marginBottom: "10px", background: "var(--primary-soft, rgba(79,140,255,0.08))" };
export const accionStyle: React.CSSProperties = { ...linkBtnStyle, fontSize: "13px" };
export const chipFocoStyle: React.CSSProperties = { display: "inline-flex", alignItems: "center", gap: "8px", padding: "6px 10px", borderRadius: "999px", fontSize: "13px", border: `1px solid ${TURBO}`, color: "var(--text-primary)", background: "rgba(240,136,62,0.12)" };
export const cerrarStyle: React.CSSProperties = { border: "none", background: "transparent", color: "var(--text-secondary)", cursor: "pointer", lineHeight: 1 };
