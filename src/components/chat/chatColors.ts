// Iniciales y color consistentes por conversación/autor, solo frontend: un
// hash determinístico de la clave (id o nombre) elige siempre el mismo color
// de una paleta fija, para que cada chofer/tienda/persona se identifique a
// simple vista sin necesitar una foto real.
// No deriva nada de datos sensibles (DNI, selfie): la clave es el nombre o
// el id que ya se muestra en pantalla.

// Paleta fija (no depende del tema claro/oscuro: igual que WhatsApp, el
// color de un avatar es decorativo y no cambia con el tema).
const PALETTE: { background: string; color: string }[] = [
  { background: "#8D6A4F", color: "#FFFFFF" }, // tierra
  { background: "#4F6F8D", color: "#FFFFFF" }, // acero
  { background: "#6B8D5A", color: "#FFFFFF" }, // oliva
  { background: "#8D5A6B", color: "#FFFFFF" }, // ciruela
  { background: "#5A7D8D", color: "#FFFFFF" }, // petróleo
  { background: "#8D7A4F", color: "#FFFFFF" }, // ocre
  { background: "#6F5A8D", color: "#FFFFFF" }, // berenjena
  { background: "#8D5F4F", color: "#FFFFFF" }, // terracota
];

function hashKey(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i += 1) {
    h = (h * 31 + key.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export function colorForKey(key: string): { background: string; color: string } {
  const k = key && key.trim() ? key.trim() : "?";
  return PALETTE[hashKey(k) % PALETTE.length];
}

// Iniciales: primera letra de hasta dos palabras (p. ej. "Juan Pérez" -> "JP",
// "Tienda Uno" -> "TU", "Lynx" -> "L"). Sin nombre, "?".
export function getInitials(name: string | null | undefined): string {
  const t = (name ?? "").trim();
  if (!t) return "?";
  const palabras = t.split(/\s+/).filter(Boolean);
  const letras = palabras.slice(0, 2).map((p) => p[0]?.toUpperCase() ?? "");
  return letras.join("") || "?";
}
