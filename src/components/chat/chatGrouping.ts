// Separadores de fecha (Hoy/Ayer/fecha) y agrupación visual de mensajes
// consecutivos del mismo autor, como WhatsApp Web. Pura presentación: no
// cambia qué mensajes llegan ni su orden (eso sigue en mergeMessages).
import type { Message } from "./chatTypes";

const DIA_MS = 24 * 60 * 60 * 1000;
// Dentro de esta ventana y del mismo autor, un mensaje se pega visualmente
// al anterior (sin repetir nombre/hora de cabecera).
const GROUP_GAP_MS = 5 * 60 * 1000;

function mismoDiaLocal(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

// "Hoy", "Ayer" o la fecha (DD/MM/AAAA). `ahora` es inyectable para test.
export function dateSeparatorLabel(iso: string, ahora: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  if (mismoDiaLocal(d, ahora)) return "Hoy";
  const ayer = new Date(ahora.getTime() - DIA_MS);
  if (mismoDiaLocal(d, ayer)) return "Ayer";
  return new Intl.DateTimeFormat("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" }).format(d);
}

function authorKey(m: Message): string {
  if (m.mine) return "mine";
  return m.author ? `u${m.author.id}` : "sistema";
}

export type ChatListItem =
  | { type: "separator"; key: string; label: string }
  | { type: "message"; key: string; message: Message; showAuthor: boolean; grouped: boolean };

// Convierte la lista de mensajes (ya mezclada y ordenada) en los ítems a
// renderizar: separadores de fecha entre días distintos, y cada mensaje
// marcado con si pegarse al anterior y si mostrar el nombre del autor
// (solo tiene sentido en mensajes recibidos, nunca en los propios).
export function buildChatItems(messages: Message[], ahora: Date = new Date()): ChatListItem[] {
  const items: ChatListItem[] = [];
  let prev: Message | null = null;
  let prevDate: Date | null = null;

  for (const m of messages) {
    const d = new Date(m.created_at);
    const valida = !Number.isNaN(d.getTime());
    const nuevoDia = !prevDate || (valida && !mismoDiaLocal(d, prevDate));

    if (nuevoDia) {
      items.push({ type: "separator", key: `sep-${m.id}`, label: dateSeparatorLabel(m.created_at, ahora) });
    }

    const mismoAutor = !!prev && authorKey(prev) === authorKey(m);
    const cerca = !!prev && valida && prevDate ? d.getTime() - prevDate.getTime() <= GROUP_GAP_MS : false;
    const grouped = !nuevoDia && mismoAutor && cerca;

    items.push({ type: "message", key: `msg-${m.id}`, message: m, showAuthor: !m.mine && !grouped, grouped });

    prev = m;
    if (valida) prevDate = d;
  }
  return items;
}
