// Lista fija de emojis para el selector del campo de escritura. No agrega
// ninguna librería nueva (se revisaron las dependencias del proyecto: no hay
// ninguna de emojis); Unicode ya lo admite el campo de texto tal cual.
export type EmojiGroup = { label: string; emojis: string[] };

export const EMOJI_GROUPS: EmojiGroup[] = [
  {
    label: "Caritas",
    emojis: ["😀", "😂", "😉", "😊", "🙂", "😍", "😘", "😅", "😢", "😭", "😡", "😮", "😴", "🤔", "😎", "🙄"],
  },
  {
    label: "Gestos",
    emojis: ["👍", "👎", "👏", "🙏", "🤝", "✋", "👌", "✌️", "💪", "🤙"],
  },
  {
    label: "Logística",
    emojis: ["📦", "🚚", "🏠", "🏬", "📍", "⏰", "✅", "❌", "⚠️", "📞", "📱", "🧾"],
  },
  {
    label: "Símbolos",
    emojis: ["❤️", "🔥", "⭐", "🎉", "💰", "🙌", "👀", "💡"],
  },
];
