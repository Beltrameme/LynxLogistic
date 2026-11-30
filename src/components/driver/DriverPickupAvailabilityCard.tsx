import React from "react";
import Card from "../ui/Card";
import Button from "../ui/Button";

type DriverPickupAvailabilityCardProps = {
  enabled: boolean;
  onToggle: () => void;
};

const cardStyle = (enabled: boolean): React.CSSProperties => ({
  position: "relative",
  overflow: "hidden",
  borderTop: `3px solid ${enabled ? "var(--primary)" : "var(--border)"}`,
  background: enabled
    ? "linear-gradient(180deg, var(--primary-soft) 0%, var(--surface) 38%, var(--surface) 100%)"
    : "var(--surface)",
});

const glowStyle: React.CSSProperties = {
  position: "absolute",
  top: "-36px",
  right: "-24px",
  width: "120px",
  height: "120px",
  borderRadius: "999px",
  background: "var(--primary-soft)",
  filter: "blur(18px)",
  pointerEvents: "none",
};

const contentStyle: React.CSSProperties = {
  position: "relative",
  zIndex: 1,
};

const titleStyle: React.CSSProperties = {
  fontSize: "18px",
  fontWeight: 800,
  color: "var(--text-primary)",
  marginBottom: "8px",
};

const textStyle: React.CSSProperties = {
  fontSize: "14px",
  lineHeight: 1.6,
  color: "var(--text-secondary)",
  marginBottom: "18px",
};

const badgeRowStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "10px",
  marginBottom: "18px",
};

const badgeStyle = (enabled: boolean): React.CSSProperties => ({
  display: "inline-flex",
  alignItems: "center",
  gap: "8px",
  minHeight: "38px",
  padding: "0 14px",
  borderRadius: "999px",
  border: "1px solid var(--border)",
  background: enabled ? "var(--primary-soft)" : "var(--surface-alt)",
  color: "var(--text-primary)",
  fontSize: "13px",
  fontWeight: 700,
});

const dotStyle = (enabled: boolean): React.CSSProperties => ({
  width: "10px",
  height: "10px",
  borderRadius: "999px",
  background: enabled ? "var(--primary)" : "var(--text-secondary)",
});

const subTextStyle: React.CSSProperties = {
  fontSize: "13px",
  color: "var(--text-secondary)",
};

const DriverPickupAvailabilityCard = ({
  enabled,
  onToggle,
}: DriverPickupAvailabilityCardProps) => {
  return (
    <Card style={cardStyle(enabled)}>
      <div style={glowStyle} />

      <div style={contentStyle}>
        <div style={titleStyle}>Disponibilidad para colecta</div>

        <div style={textStyle}>
          Indicá si hoy estás disponible para realizar colectas antes de pasar
          por depósito. Esta preferencia después puede alimentar la asignación
          real desde backend.
        </div>

        <div style={badgeRowStyle}>
          <div style={badgeStyle(enabled)}>
            <span style={dotStyle(enabled)} />
            {enabled ? "Hago colecta hoy" : "No hago colecta hoy"}
          </div>

          <span style={subTextStyle}>
            Estado operativo del día para colectas
          </span>
        </div>

        <Button
          variant={enabled ? "secondary" : "primary"}
          onClick={onToggle}
          fullWidth
        >
          {enabled ? "Desactivar colecta de hoy" : "Activar colecta de hoy"}
        </Button>
      </div>
    </Card>
  );
};

export default DriverPickupAvailabilityCard;