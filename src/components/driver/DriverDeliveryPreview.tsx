import React from "react";
import Card from "../ui/Card";
import Button from "../ui/Button";
import type { DriverDeliveryPreview as DriverDeliveryPreviewItem } from "../../types/driver";

type DriverDeliveryPreviewProps = {
  items: DriverDeliveryPreviewItem[];
};

const headerStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "12px",
  marginBottom: "16px",
};

const titleStyle: React.CSSProperties = {
  fontSize: "18px",
  fontWeight: 800,
  color: "var(--text-primary)",
};

const subtitleStyle: React.CSSProperties = {
  fontSize: "13px",
  color: "var(--text-secondary)",
  marginTop: "4px",
};

const tableStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "10px",
};

const rowStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1.1fr 1fr 0.8fr 0.8fr 0.8fr",
  gap: "12px",
  alignItems: "center",
  border: "1px solid var(--border)",
  borderRadius: "18px",
  background: "var(--surface-alt)",
  padding: "14px",
};

const headCellStyle: React.CSSProperties = {
  fontSize: "12px",
  fontWeight: 700,
  color: "var(--text-secondary)",
  textTransform: "uppercase",
  letterSpacing: "0.06em",
};

const cellStyle: React.CSSProperties = {
  fontSize: "14px",
  color: "var(--text-primary)",
  fontWeight: 600,
};

const mutedCellStyle: React.CSSProperties = {
  ...cellStyle,
  color: "var(--text-secondary)",
};

const DriverDeliveryPreview = ({ items }: DriverDeliveryPreviewProps) => {
  return (
    <Card>
      <div style={headerStyle}>
        <div>
          <div style={titleStyle}>Vista rápida de envíos</div>
          <div style={subtitleStyle}>
            Próximamente puede conectarse con la lista completa del driver
          </div>
        </div>

        <Button variant="secondary">Ver todos</Button>
      </div>

      <div style={tableStyle}>
        <div style={rowStyle}>
          <div style={headCellStyle}>Tracking</div>
          <div style={headCellStyle}>Destinatario</div>
          <div style={headCellStyle}>Zona</div>
          <div style={headCellStyle}>Estado</div>
          <div style={headCellStyle}>ETA</div>
        </div>

        {items.map((item) => (
          <div key={item.id} style={rowStyle}>
            <div style={cellStyle}>{item.tracking}</div>
            <div style={cellStyle}>{item.recipient}</div>
            <div style={mutedCellStyle}>{item.zone}</div>
            <div style={mutedCellStyle}>{item.status}</div>
            <div style={mutedCellStyle}>{item.etaLabel}</div>
          </div>
        ))}
      </div>
    </Card>
  );
};

export default DriverDeliveryPreview;