// En línea: visto en el chat en los últimos 2 minutos (lo calcula el
// servidor). Solo existe para charlas de a uno: no inventamos presencia para
// choferes ni tiendas, que no la tienen.
import React from "react";

export default function OnlineDot({ on }: { on: boolean }) {
  return (
    <span
      role="img"
      aria-label={on ? "en línea" : "desconectado"}
      title={on ? "En línea" : "Desconectado"}
      style={{
        width: "9px", height: "9px", borderRadius: "999px", flex: "0 0 auto", display: "inline-block",
        background: on ? "var(--success, #2ea043)" : "transparent", border: `1px solid ${on ? "var(--success, #2ea043)" : "var(--text-secondary)"}`,
      }}
    />
  );
}
