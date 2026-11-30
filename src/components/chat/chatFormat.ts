// Formato de texto del chat, compartido entre MensajesPage.tsx y los
// componentes de presentación (para no tener dos copias de las mismas
// reglas). Mismo comportamiento que ya existía en MensajesPage.tsx.
import type { Conversation, ConversationKind } from "./chatTypes";

export function hora(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hoy = new Date();
  const mismoDia = d.toDateString() === hoy.toDateString();
  return new Intl.DateTimeFormat("es-AR", mismoDia
    ? { hour: "2-digit", minute: "2-digit" }
    : { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(d);
}

export const kindLabel = (k: ConversationKind) => (k === "driver" ? "Chofer" : k === "store" ? "Tienda" : "De a uno");

// Para el equipo: a quién está asignada una charla de tienda o de chofer.
export const asignadaLabel = (c: Conversation) => (c.assigned_to == null ? ""
  : c.assigned_to.length ? `Asignada a ${c.assigned_to.map((a) => a.name).join(", ")}` : "Sin asignar");
