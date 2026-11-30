// Error del chat interno con su código HTTP y un código estable para la web y la app.
class ChatError extends Error {
  constructor(message, status = 400, code = "BAD_REQUEST") {
    super(message);
    this.name = "ChatError";
    this.status = status;
    this.code = code;
  }
}

module.exports = { ChatError };
