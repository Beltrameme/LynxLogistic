// Cliente de la API de Claude para el asistente. Es lo único que habla con
// Anthropic: el servicio recibe `callModel` por dependencia (en las pruebas,
// uno simulado), así que el SDK se carga recién cuando hay clave.
//
// - El system prompt (reglas + material, siempre igual) va con cache_control:
//   desde la segunda pregunta en ~5 minutos se lee de la caché (~10% del costo).
// - En los modelos que lo admiten, `fallbacks: "default"`: si el modelo
//   rechaza el pedido por sus salvaguardas, la API lo reintenta en otro modelo
//   dentro de la misma llamada.

const { AssistantError } = require("./errors");

// Modelos con respaldo del lado del servidor (forma "default").
const CON_FALLBACK = new Set(["claude-opus-5-5", "claude-opus-5", "claude-fable-5-1", "claude-sonnet-5-5"]);
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

function loadSdk() {
  const sdk = require("@anthropic-ai/sdk");
  return sdk.default ?? sdk;
}

// Traduce un error del SDK, del más específico al más general.
function traducir(err, Anthropic) {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new AssistantError("la clave de la API no es válida", 503, "MODEL_AUTH", { cause: err });
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new AssistantError("el asistente está ocupado", 503, "MODEL_BUSY", { cause: err, retryable: true });
  }
  if (err instanceof Anthropic.BadRequestError) {
    return new AssistantError("pedido inválido para la API", 502, "MODEL_BAD_REQUEST", { cause: err });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new AssistantError("no se pudo conectar con la API", 503, "MODEL_UNREACHABLE", { cause: err, retryable: true });
  }
  if (err instanceof Anthropic.APIError) {
    return new AssistantError(`la API respondió ${err.status ?? "con error"}`, 503, "MODEL_ERROR", { cause: err, retryable: true });
  }
  return new AssistantError("error al consultar el modelo", 503, "MODEL_ERROR", { cause: err });
}

function createClaudeClient({ apiKey, model, effort = "low", maxTokens = 8000, timeoutMs = 60_000, sdk = null }) {
  const Anthropic = sdk ?? loadSdk();
  const client = new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 2 });
  const fallback = CON_FALLBACK.has(model);

  return async function callModel({ system, messages }) {
    const params = {
      model,
      max_tokens: maxTokens,
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages,
      output_config: { effort },
    };
    let res;
    try {
      res = fallback
        ? await client.beta.messages.create({ ...params, betas: [FALLBACK_BETA], fallbacks: "default" })
        : await client.messages.create(params);
    } catch (err) {
      throw traducir(err, Anthropic);
    }
    const text = (res.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    const u = res.usage ?? {};
    return {
      text,
      stop_reason: res.stop_reason ?? null,
      model: res.model ?? model,
      usage: {
        input_tokens: u.input_tokens ?? null,
        output_tokens: u.output_tokens ?? null,
        cache_read_tokens: u.cache_read_input_tokens ?? null,
        cache_write_tokens: u.cache_creation_input_tokens ?? null,
      },
    };
  };
}

module.exports = { createClaudeClient, traducir, CON_FALLBACK, FALLBACK_BETA };
