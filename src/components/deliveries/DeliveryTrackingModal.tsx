// DeliveryTrackingPanel dentro de un modal, para pantallas sin detalle propio
// (Impresión de etiquetas: la usa el vendedor y el panel). Mismo overlay que
// el detalle de Envíos (Deliveries.tsx).
import React, { useEffect } from "react";
import Card from "../ui/Card";
import Button from "../ui/Button";
import DeliveryTrackingPanel from "./DeliveryTrackingPanel";

type Props = {
  deliveryId: number;
  title?: string;
  token: string | null;
  onClose: () => void;
};

export default function DeliveryTrackingModal({ deliveryId, title, token, onClose }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 100,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "16px",
        background: "rgba(0,0,0,0.65)",
      }}
    >
      <div style={{ position: "absolute", inset: 0 }} onClick={onClose} />
      <Card style={{ position: "relative", width: "100%", maxWidth: "560px", maxHeight: "85vh", overflowY: "auto" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "14px" }}>
          <h2 style={{ margin: 0, color: "var(--text-primary)", fontSize: "20px" }}>{title ?? `Envío #${deliveryId}`}</h2>
          <Button variant="ghost" onClick={onClose}>
            Cerrar
          </Button>
        </div>
        <DeliveryTrackingPanel deliveryId={deliveryId} token={token} explainNotNative />
      </Card>
    </div>
  );
}
