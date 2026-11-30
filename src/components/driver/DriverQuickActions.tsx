import React from "react";
import { useNavigate } from "react-router-dom";
import Card from "../ui/Card";
import Button from "../ui/Button";
import type { DriverQuickAction } from "../../types/driver";

type DriverQuickActionsProps = {
  items: DriverQuickAction[];
};

const titleStyle: React.CSSProperties = {
  fontSize: "18px",
  fontWeight: 800,
  color: "var(--text-primary)",
  marginBottom: "16px",
};

const listStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "12px",
};

const itemStyle: React.CSSProperties = {
  border: "1px solid var(--border)",
  borderRadius: "18px",
  background: "var(--surface-alt)",
  padding: "14px",
};

const itemTitleStyle: React.CSSProperties = {
  fontSize: "15px",
  fontWeight: 800,
  color: "var(--text-primary)",
  marginBottom: "6px",
};

const itemDescriptionStyle: React.CSSProperties = {
  fontSize: "13px",
  lineHeight: 1.5,
  color: "var(--text-secondary)",
  marginBottom: "12px",
};

const DriverQuickActions = ({ items }: DriverQuickActionsProps) => {
  const navigate = useNavigate();

  return (
    <Card>
      <div style={titleStyle}>Accesos rápidos</div>

      <div style={listStyle}>
        {items.map((item) => (
          <div key={item.id} style={itemStyle}>
            <div style={itemTitleStyle}>{item.title}</div>
            <div style={itemDescriptionStyle}>{item.description}</div>

            <Button
              variant="secondary"
              disabled={item.disabled}
              onClick={() => {
                if (item.to) navigate(item.to);
              }}
              fullWidth
            >
              {item.disabled ? "Disponible luego" : "Abrir"}
            </Button>
          </div>
        ))}
      </div>
    </Card>
  );
};

export default DriverQuickActions;