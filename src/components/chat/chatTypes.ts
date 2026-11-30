// Tipos compartidos del chat interno (bandeja, charla, directorio), para que
// los componentes de presentación y MensajesPage.tsx usen exactamente los
// mismos. No cambia ninguna forma que ya devuelve la API: son los mismos
// tipos que ya vivían en MensajesPage.tsx, solo movidos a un lugar común.

// driver: la charla fija de un chofer con Lynx; store: la de una tienda;
// direct: dos personas del equipo.
export type ConversationKind = "driver" | "store" | "direct";

export type Conversation = {
  id: number;
  kind: ConversationKind;
  role: "team" | "member";
  title: string | null;
  subject: { id: number; name: string } | null;
  store: { id: number; name: string } | null;
  // De a uno: la otra persona y si está en línea.
  other?: { id: number; name: string; online: boolean } | null;
  can_write: boolean;
  last_message: { id: number; body: string; author_name: string | null; created_at: string } | null;
  unread: number;
  // Si es de «Mis chats» del usuario (lo que no es del equipo, siempre).
  mine?: boolean;
  // Solo para el equipo, en chats de tienda y chofer: a quién está asignada
  // (vacío = a nadie) y si lo último lo escribió el chofer o la tienda.
  assigned_to?: { id: number; name: string }[];
  awaiting_reply?: boolean;
};

export type Inbox = {
  conversations: Conversation[];
  // Si es del equipo interno: puede abrir la charla de cualquier chofer.
  is_team: boolean;
  unread_total: number;
};

// La cita a otro mensaje (Hito 2.2, consume el contrato de la etapa 2.1 del
// backend tal cual). `available: false` nunca trae autor ni texto — ni el
// backend los manda en ese caso, ni este tipo los admite.
export type ReplyTo =
  | { id: number; available: true; author_id: number | null; author_name: string | null; kind: "text" | "handoff"; body: string }
  | { id: number; available: false };

export type Message = {
  id: number;
  kind: "text" | "handoff";
  body: string;
  created_at: string;
  author: { id: number; name: string } | null;
  mine: boolean;
  from_team: boolean;
  // Ausente o null: el mensaje no responde a nada (incluye todo lo que ya
  // existía antes de esta etapa, compatibilidad hacia atrás).
  reply_to?: ReplyTo | null;
};

export type ConversationPage = {
  conversation: Omit<Conversation, "last_message" | "unread">;
  messages: Message[];
  has_more: boolean;
};

export type Driver = { id: number; name: string; conversation_id: number | null };
export type Store = { id: number; name: string; conversation_id: number | null; sellers: number };
export type Person = { id: number; name: string; profile: string | null; online: boolean; conversation_id: number | null };
