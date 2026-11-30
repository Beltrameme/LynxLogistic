// La cita a otro mensaje: autor + fragmento, con una barra de acento a la
// izquierda (como WhatsApp). La usan dos lugares, sin duplicar esta
// presentación:
//   - el borrador de respuesta, arriba del campo de escritura (con «Cancelar»);
//   - adentro de una burbuja ya enviada (clickeable, para ir al original).
// Si `available` es false, nunca se le pasan autor ni texto: este componente
// ni siquiera los muestra si por error llegaran, por las dudas.
import React from "react";

const base: React.CSSProperties = {
  display: "flex", alignItems: "flex-start", gap: "8px", padding: "6px 8px",
  borderLeft: "3px solid var(--primary, #4f8cff)", borderRadius: "6px",
  background: "var(--surface-alt)", fontSize: "13px", width: "100%", boxSizing: "border-box",
};
const ellipsis: React.CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

export default function ReplyPreview({
  authorName, body, available, onCancel, onClick,
}: {
  authorName?: string | null;
  body?: string | null;
  available: boolean;
  onCancel?: () => void;
  onClick?: () => void;
}) {
  const contenido = !available ? (
    <span style={{ ...smallMuted(), fontStyle: "italic" }}>Mensaje no disponible</span>
  ) : (
    <span style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
      <span style={{ fontWeight: 700, color: "var(--primary, #4f8cff)", ...ellipsis }}>{authorName || "Sistema"}</span>
      <span style={{ ...ellipsis, color: "var(--text-secondary)" }}>{body}</span>
    </span>
  );

  const clickable = available && !!onClick;
  const wrapperProps = clickable
    ? {
        role: "button" as const, tabIndex: 0,
        "aria-label": `Ir al mensaje citado${authorName ? ` de ${authorName}` : ""}`,
        onClick,
        onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick?.(); } },
        style: { ...base, cursor: "pointer" },
      }
    : { style: base };

  return (
    <div {...wrapperProps}>
      {contenido}
      {onCancel ? (
        <button
          type="button" aria-label="Cancelar respuesta" onClick={(e) => { e.stopPropagation(); onCancel(); }}
          style={{ background: "transparent", border: "none", color: "var(--text-secondary)", cursor: "pointer", padding: "2px", font: "inherit", flex: "0 0 auto" }}
        >
          ✕
        </button>
      ) : null}
    </div>
  );
}

function smallMuted(): React.CSSProperties {
  return { color: "var(--text-secondary)" };
}
