import React from "react";
import Card from "../ui/Card";
import type {
  DriverDailySummary,
  DriverPerformanceSummary,
} from "../../types/driver";

type DriverSummaryCardsProps = {
  todaySummary: DriverDailySummary;
  performanceSummary: DriverPerformanceSummary;
};

const gridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
  gap: "16px",
};

const cardStyle = (accent: string): React.CSSProperties => ({
  borderTop: `3px solid ${accent}`,
  background:
    "linear-gradient(180deg, var(--surface) 0%, var(--surface) 65%, var(--surface-alt) 100%)",
});

const titleStyle: React.CSSProperties = {
  fontSize: "14px",
  fontWeight: 700,
  color: "var(--text-secondary)",
  marginBottom: "12px",
  textTransform: "uppercase",
  letterSpacing: "0.05em",
};

const valueStyle: React.CSSProperties = {
  fontSize: "30px",
  fontWeight: 800,
  color: "var(--text-primary)",
  lineHeight: 1,
};

const helperStyle: React.CSSProperties = {
  fontSize: "13px",
  color: "var(--text-secondary)",
  marginTop: "10px",
};

const listStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr 1fr",
  gap: "10px",
  marginTop: "16px",
};

const itemStyle = (accent?: string): React.CSSProperties => ({
  border: "1px solid var(--border)",
  borderRadius: "18px",
  background: accent ? "var(--primary-soft)" : "var(--surface-alt)",
  padding: "12px 14px",
});

const itemLabelStyle: React.CSSProperties = {
  fontSize: "12px",
  color: "var(--text-secondary)",
  marginBottom: "6px",
};

const itemValueStyle: React.CSSProperties = {
  fontSize: "18px",
  fontWeight: 800,
  color: "var(--text-primary)",
};

const formatCurrency = (value: number) =>
  `$ ${value.toLocaleString("es-AR", { maximumFractionDigits: 0 })}`;

const DriverSummaryCards = ({
  todaySummary,
  performanceSummary,
}: DriverSummaryCardsProps) => {
  const netEstimated =
    performanceSummary.estimatedBonus - performanceSummary.estimatedPenalty;

  return (
    <div style={gridStyle}>
      <Card style={cardStyle("var(--primary)")}>
        <div style={titleStyle}>Resumen del día</div>
        <div style={valueStyle}>{todaySummary.assignedDeliveries}</div>
        <div style={helperStyle}>envíos asignados hoy</div>

        <div style={listStyle}>
          <div style={itemStyle("var(--success)")}>
            <div style={itemLabelStyle}>Entregados</div>
            <div style={itemValueStyle}>{todaySummary.delivered}</div>
          </div>

          <div style={itemStyle()}>
            <div style={itemLabelStyle}>Pendientes</div>
            <div style={itemValueStyle}>{todaySummary.pending}</div>
          </div>

          <div style={itemStyle()}>
            <div style={itemLabelStyle}>Incidencias</div>
            <div style={itemValueStyle}>{todaySummary.incidents}</div>
          </div>

          <div style={itemStyle()}>
            <div style={itemLabelStyle}>Efectividad</div>
            <div style={itemValueStyle}>
              {todaySummary.assignedDeliveries > 0
                ? `${Math.round(
                    (todaySummary.delivered / todaySummary.assignedDeliveries) *
                      100
                  )}%`
                : "0%"}
            </div>
          </div>
        </div>
      </Card>

      <Card style={cardStyle("var(--warning)")}>
        <div style={titleStyle}>Desempeño e incentivos</div>
        <div style={valueStyle}>{formatCurrency(netEstimated)}</div>
        <div style={helperStyle}>neto estimado del día</div>

        <div style={listStyle}>
          <div style={itemStyle("var(--success)")}>
            <div style={itemLabelStyle}>Antes de 21 hs</div>
            <div style={itemValueStyle}>{performanceSummary.before21}</div>
          </div>

          <div style={itemStyle()}>
            <div style={itemLabelStyle}>21 a 22 hs</div>
            <div style={itemValueStyle}>
              {performanceSummary.between21And22}
            </div>
          </div>

          <div style={itemStyle()}>
            <div style={itemLabelStyle}>22 a 23 hs</div>
            <div style={itemValueStyle}>
              {performanceSummary.between22And23}
            </div>
          </div>

          <div style={itemStyle()}>
            <div style={itemLabelStyle}>Después de 23 hs</div>
            <div style={itemValueStyle}>{performanceSummary.after23}</div>
          </div>
        </div>

        <div style={{ ...helperStyle, marginTop: "16px" }}>
          Bonus estimado: {formatCurrency(performanceSummary.estimatedBonus)} ·
          Ajuste estimado:{" "}
          {formatCurrency(performanceSummary.estimatedPenalty)}
        </div>
      </Card>
    </div>
  );
};

export default DriverSummaryCards;