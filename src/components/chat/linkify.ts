// Partir el texto de un mensaje en tramos de texto plano y de URL, para que
// MessageBubble pueda renderizar las URL como enlace sin tocar el resto.
// Nunca usa dangerouslySetInnerHTML: el que llama recibe strings y los
// renderiza como texto o como <a>, React escapa todo solo.
export type TextSegment = { type: "text"; value: string } | { type: "link"; value: string };

// http(s) seguido de cualquier cosa que no sea espacio o un cierre de frase
// pegado al final (coma, punto final, paréntesis) para no comerse la
// puntuación de la oración.
const URL_RE = /https?:\/\/[^\s]+[^\s.,;:!?)\]]/g;

export function linkifyText(body: string): TextSegment[] {
  if (!body) return [];
  const out: TextSegment[] = [];
  let last = 0;
  for (const m of body.matchAll(URL_RE)) {
    const start = m.index ?? 0;
    if (start > last) out.push({ type: "text", value: body.slice(last, start) });
    out.push({ type: "link", value: m[0] });
    last = start + m[0].length;
  }
  if (last < body.length) out.push({ type: "text", value: body.slice(last) });
  return out;
}
