// El "data" que viaja en un push de Expo. Expo solo le entrega al teléfono
// title, body y data: el "type" del mensaje, si queda afuera, se pierde, y la
// app (Push.tsx, normalizeKind) clasifica el aviso leyendo data.type. Por eso
// se copia adentro. Si el que llama ya puso su propio data.type (el código
// legacy lo hace así), se respeta el suyo.
function pushData(message = {}) {
  const extra = {};
  if (message.type) extra.type = message.type;
  if (message.recipient) extra.recipient = message.recipient;
  return { ...extra, ...(message.data || {}) };
}

module.exports = { pushData };
