import React from "react";
import Card from "../ui/Card";
import type { DriverWeeklyPerformanceItem } from "../../types/driver";

type DriverWeeklyPerformanceProps = {
  items: DriverWeeklyPerformanceItem[];
};

const headerStyle: React.CSSProperties = {
  marginBottom: "18px",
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

const chartRowStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(7, minmax(0, 1fr))",
  gap: "14px",
  alignItems: "end",
  minHeight: "220px",
};

const columnStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "flex-end",
  gap: "10px",
  minHeight: "220px",
};

const valueStyle: React.CSSProperties = {
  fontSize: "13px",
  fontWeight: 700,
  color: "var(--text-primary)",
};

const barWrapStyle: React.CSSProperties = {
  width: "100%",
  height: "150px",
  display: "flex",
  alignItems: "flex-end",
};

const getBarStyle = (heightPercent: number): React.CSSProperties => ({
  width: "100%",
  height: `${Math.max(heightPercent, 12)}%`,
  borderRadius: "18px 18px 10px 10px",
  background: "linear-gradient(180deg, rgba(198,165,106,0.95), rgba(198,165,106,0.45))",
  border: "1px solid var(--border)",
  boxShadow: "var(--shadow)",
});

const labelStyle: React.CSSProperties = {
  fontSize: "12px",
  color: "var(--text-secondary)",
  fontWeight: 600,
};

const DriverWeeklyPerformance = ({
  items,
}: DriverWeeklyPerformanceProps) => {
  const maxValue = Math.max(...items.map((item) => item.deliveries), 1);

  return (
    <Card>
      <div style={headerStyle}>
        <div style={titleStyle}>Rendimiento semanal</div>
        <div style={subtitleStyle}>
          Entregas realizadas por día durante la semana
        </div>
      </div>

      <div style={chartRowStyle}>
        {items.map((item) => {
          const heightPercent = (item.deliveries / maxValue) * 100;

          return (
            <div key={item.dayLabel} style={columnStyle}>
              <div style={valueStyle}>{item.deliveries}</div>

              <div style={barWrapStyle}>
                <div style={getBarStyle(heightPercent)} />
              </div>

              <div style={labelStyle}>{item.dayLabel}</div>
            </div>
          );
        })}
      </div>
    </Card>
  );
};

export default DriverWeeklyPerformance;