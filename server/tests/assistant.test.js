// Asistente de ayuda (sin base): el prompt, la marca de derivación, el link de
// WhatsApp, el historial que va al modelo, la configuración y los errores del SDK.

const test = require("node:test");
const assert = require("node:assert/strict");

const prompt = require("../current/assistant/prompt");
const svc = require("../current/assistant/assistantService");
const { traducir, createClaudeClient, CON_FALLBACK, FALLBACK_BETA } = require("../current/assistant/claudeClient");
const { AssistantError } = require("../current/assistant/errors");

test("prompt: las reglas y los cinco documentos, en orden y siempre iguales", () => {
  const docs = prompt.cargarMaterial();
  assert.deepEqual(docs.map((d) => d.archivo), [
    "01-alta-e-ingreso.md", "02-turbo.md", "03-colectas.md", "04-repartos.md", "05-preguntas-frecuentes.md",
  ]);
  assert.ok(docs.every((d) => d.titulo && !d.titulo.endsWith(".md")), "cada uno con su título");
  const a = prompt.buildSystemPrompt();
  assert.equal(a, prompt.buildSystemPrompt(), "mismo texto byte a byte (prompt caching)");
  assert.ok(a.startsWith(prompt.REGLAS));
  assert.equal((a.match(/<documento titulo=/g) ?? []).length, 5);
  assert.ok(a.includes("«Salir a la calle»") && a.includes("Envíos Flex"));
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(a) && !a.includes("&#91;image"), "sin fechas ni marcadores de imagen");
  assert.ok(!a.includes("https://"), "sin links");
});

test("derivar: la marca en la última línea se saca y marca el pase a coordinación", () => {
  assert.deepEqual(svc.parseReply("Eso no está en los instructivos.\n[DERIVAR]"), { text: "Eso no está en los instructivos.", escalated: true });
  assert.deepEqual(svc.parseReply("  Tocá «Terminar».  "), { text: "Tocá «Terminar».", escalated: false });
  assert.deepEqual(svc.parseReply("No sé [DERIVAR] eso"), { text: "No sé  eso", escalated: true });
  assert.deepEqual(svc.parseReply("[DERIVAR]"), { text: "", escalated: true });
});

test("formato: se sacan negritas, títulos y viñetas con asterisco; lo demás queda igual", () => {
  assert.equal(svc.sinFormato("1. Tocá **Colectas** en la barra."), "1. Tocá Colectas en la barra.");
  assert.equal(svc.sinFormato("## Pasos\n* uno\n* dos"), "Pasos\n- uno\n- dos");
  assert.equal(svc.sinFormato("Tocá *«Acepto»* ya"), "Tocá «Acepto» ya");
  assert.equal(svc.sinFormato("__Ojo__: el turbo_id y 2*3"), "Ojo: el turbo_id y 2*3");
  assert.equal(svc.sinFormato("Tocá «Llegué» y después «Cerrar parada»."), "Tocá «Llegué» y después «Cerrar parada».");
});

test("whatsapp: link a coordinación con la pregunta escrita; sin número, nada", () => {
  assert.equal(svc.whatsappUrl(null, { pregunta: "x" }), null);
  const url = svc.whatsappUrl("5491112345678", { username: "chofer1", pregunta: "¿y el pago?" });
  assert.ok(url.startsWith("https://wa.me/5491112345678?text="));
  assert.equal(decodeURIComponent(url.split("text=")[1]), "Hola, soy chofer1. Necesito ayuda con la app: ¿y el pago?");
});

test("pregunta: si no es texto se rechaza antes de tocar la base o el modelo", async () => {
  const nada = () => { throw new Error("no debería llamarse"); };
  const db = { query: nada };
  for (const text of [{ role: "system", content: "x" }, ["hola"], 42, true]) {
    await assert.rejects(svc.ask(db, { userId: 1, text }, { callModel: nada }), (e) => e instanceof AssistantError && e.status === 400 && e.code === "BAD_VALUE");
  }
  await assert.rejects(svc.ask(db, { userId: 1, text: "  " }, { callModel: nada }), (e) => e.code === "EMPTY");
});

test("historial: alterna, sin intentos fallidos, empieza por una pregunta", () => {
  const rows = [
    { role: "assistant", content: "hola" },
    { role: "user", content: "a" },
    { role: "assistant", content: "A" },
    { role: "user", content: "b", error: "MODEL_BUSY: x" },
    { role: "user", content: "c" },
    { role: "user", content: "d" },
  ];
  assert.deepEqual(svc.historyToMessages(rows), [
    { role: "user", content: "a" }, { role: "assistant", content: "A" }, { role: "user", content: "d" },
  ]);
});

test("configuración: del entorno, con valores por defecto", () => {
  const d = svc.configFromEnv({});
  assert.deepEqual(d, { apiKey: null, model: "claude-haiku-5-5", effort: "low", dailyLimit: 30, dailyLimitInterno: 60, whatsapp: null });
  assert.equal(svc.configFromEnv({ ASSISTANT_DAILY_LIMIT_INTERNO: "80" }).dailyLimitInterno, 80);
  assert.equal(svc.configFromEnv({ ASSISTANT_DAILY_LIMIT_INTERNO: "x" }).dailyLimitInterno, 60);
  const c = svc.configFromEnv({ ASSISTANT_API_KEY: "k", ASSISTANT_MODEL: "claude-haiku-5-5", ASSISTANT_DAILY_LIMIT: "5", ASSISTANT_WHATSAPP: "+54 9 11 1234-5678" });
  assert.equal(c.apiKey, "k");
  assert.equal(c.dailyLimit, 5);
  assert.equal(c.whatsapp, "5491112345678");
  assert.equal(svc.configFromEnv({ ASSISTANT_DAILY_LIMIT: "0" }).dailyLimit, 30);
});

// SDK falso con la misma forma de errores que el real.
class APIError extends Error { constructor(status, m) { super(m); this.status = status; } }
class BadRequestError extends APIError {}
class AuthenticationError extends APIError {}
class PermissionDeniedError extends APIError {}
class RateLimitError extends APIError {}
class APIConnectionError extends APIError {}
const FakeSdk = Object.assign(function () {}, { APIError, BadRequestError, AuthenticationError, PermissionDeniedError, RateLimitError, APIConnectionError });

test("errores del SDK: los de reintentar se marcan; ninguno sale crudo", () => {
  const c = (e) => traducir(e, FakeSdk);
  assert.equal(c(new RateLimitError(429, "x")).code, "MODEL_BUSY");
  assert.equal(c(new RateLimitError(429, "x")).retryable, true);
  assert.equal(c(new AuthenticationError(401, "x")).code, "MODEL_AUTH");
  assert.equal(c(new BadRequestError(400, "x")).code, "MODEL_BAD_REQUEST");
  assert.equal(c(new APIConnectionError(undefined, "x")).code, "MODEL_UNREACHABLE");
  assert.equal(c(new APIError(529, "x")).code, "MODEL_ERROR");
  assert.ok(c(new Error("x")) instanceof AssistantError);
});

test("cliente: system con caché, effort, y respaldo del servidor solo en los modelos que lo admiten", async () => {
  const calls = [];
  function Sdk() {
    this.messages = { create: async (p) => { calls.push(["messages", p]); return resp(p.model); } };
    this.beta = { messages: { create: async (p) => { calls.push(["beta", p]); return resp(p.model); } } };
  }
  const resp = (model) => ({
    model, stop_reason: "end_turn",
    content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Tocá " }, { type: "text", text: "«Terminar»." }],
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 },
  });
  Object.assign(Sdk, { APIError });
  const opus = createClaudeClient({ apiKey: "k", model: "claude-opus-5-5", sdk: Sdk });
  const r = await opus({ system: "S", messages: [{ role: "user", content: "?" }] });
  assert.equal(r.text, "Tocá «Terminar».");
  assert.deepEqual(r.usage, { input_tokens: 10, output_tokens: 5, cache_read_tokens: 9000, cache_write_tokens: 0 });
  const [via, p] = calls[0];
  assert.equal(via, "beta");
  assert.deepEqual(p.betas, [FALLBACK_BETA]);
  assert.equal(p.fallbacks, "default");
  assert.deepEqual(p.system, [{ type: "text", text: "S", cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(p.output_config, { effort: "low" });
  assert.ok(!("temperature" in p) && !("thinking" in p));

  assert.ok(!CON_FALLBACK.has("claude-haiku-5-5"));
  const haiku = createClaudeClient({ apiKey: "k", model: "claude-haiku-5-5", effort: "medium", sdk: Sdk });
  await haiku({ system: "S", messages: [{ role: "user", content: "?" }] });
  assert.equal(calls[1][0], "messages");
  assert.ok(!("fallbacks" in calls[1][1]) && !("betas" in calls[1][1]));
});
