// Avatar con iniciales y color consistente por nombre/clave (nunca una foto
// real: ver la auditoría, no hay ninguna foto de perfil pública en todo el
// sistema, y las selfies de verificación del chofer no se reutilizan acá).
import React from "react";
import { colorForKey, getInitials } from "./chatColors";

type Size = "sm" | "md" | "lg";
const DIAMETER: Record<Size, number> = { sm: 28, md: 36, lg: 44 };
const FONT: Record<Size, number> = { sm: 11, md: 13, lg: 16 };

export default function Avatar({ name, size = "md", colorKey }: { name: string | null | undefined; size?: Size; colorKey?: string }) {
  const { background, color } = colorForKey(colorKey ?? name ?? "");
  const d = DIAMETER[size];
  return (
    <span
      aria-hidden="true"
      style={{
        width: `${d}px`, height: `${d}px`, minWidth: `${d}px`, borderRadius: "999px",
        background, color, display: "inline-flex", alignItems: "center", justifyContent: "center",
        fontSize: `${FONT[size]}px`, fontWeight: 700, flex: "0 0 auto", userSelect: "none",
      }}
    >
      {getInitials(name)}
    </span>
  );
}
