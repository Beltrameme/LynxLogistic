// Modal de Colectas en vivo (el mismo que usaba ColectasEnVivoPage), compartido
// por el detalle de colecta, el detalle de tienda y la corrección guiada.
import React from "react";
import Card from "../ui/Card";
import Button from "../ui/Button";

export default function EnVivoModal({ title, onClose, children, width = "600px", zIndex = 100 }: {
  title: React.ReactNode; onClose: () => void; children: React.ReactNode; width?: string; zIndex?: number;
}) {
  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "40px 16px", zIndex, overflowY: "auto" }}>
      <div role="dialog" aria-label={typeof title === "string" ? title : undefined} onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: width }}>
        <Card>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: "14px" }}>
            <h3 style={{ margin: 0, fontSize: "18px", color: "var(--text-primary)" }}>{title}</h3>
            <Button variant="secondary" onClick={onClose}>Cerrar</Button>
          </div>
          {children}
        </Card>
      </div>
    </div>
  );
}
