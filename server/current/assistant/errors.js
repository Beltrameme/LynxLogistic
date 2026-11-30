// Error del asistente con su código HTTP y un código estable para la app.
class AssistantError extends Error {
  constructor(message, status = 400, code = "BAD_REQUEST", { cause = null, retryable = false } = {}) {
    super(message);
    this.name = "AssistantError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    if (cause) this.cause = cause;
  }
}

module.exports = { AssistantError };
