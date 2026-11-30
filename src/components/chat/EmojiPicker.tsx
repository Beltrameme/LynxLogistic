// Selector de emojis del campo de escritura: una grilla fija por grupos, sin
// agregar ninguna librería nueva (no hay ninguna de emojis entre las
// dependencias del proyecto).
import React, { useState } from "react";
import Card from "../ui/Card";
import { EMOJI_GROUPS } from "./emojiList";

const tabStyle = (active: boolean): React.CSSProperties => ({
  minHeight: "28px", padding: "2px 10px", borderRadius: "999px", fontSize: "12px", cursor: "pointer", font: "inherit",
  border: `1px solid ${active ? "var(--primary, #4f8cff)" : "var(--border)"}`,
  background: active ? "var(--primary-soft, rgba(79,140,255,0.12))" : "transparent", color: "var(--text-primary)",
});

export default function EmojiPicker({ onPick, onClose }: { onPick: (emoji: string) => void; onClose: () => void }) {
  const [grupo, setGrupo] = useState(0);
  return (
    <Card
      padding="10px"
      style={{ position: "absolute", bottom: "calc(100% + 8px)", left: 0, width: "280px", maxHeight: "260px", zIndex: 5, display: "flex", flexDirection: "column", gap: "8px" }}
    >
      <div role="tablist" aria-label="Grupos de emojis" style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
        {EMOJI_GROUPS.map((g, i) => (
          <button key={g.label} type="button" role="tab" aria-selected={grupo === i} style={tabStyle(grupo === i)} onClick={() => setGrupo(i)}>
            {g.label}
          </button>
        ))}
        <button type="button" aria-label="Cerrar selector de emojis" onClick={onClose}
          style={{ marginLeft: "auto", background: "transparent", border: "none", color: "var(--text-secondary)", cursor: "pointer", font: "inherit" }}>
          ✕
        </button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: "4px", overflowY: "auto" }}>
        {EMOJI_GROUPS[grupo].emojis.map((e) => (
          <button key={e} type="button" aria-label={`Insertar ${e}`} onClick={() => onPick(e)}
            style={{ fontSize: "20px", padding: "4px", border: "none", background: "transparent", cursor: "pointer", borderRadius: "8px", lineHeight: 1 }}>
            {e}
          </button>
        ))}
      </div>
    </Card>
  );
}
