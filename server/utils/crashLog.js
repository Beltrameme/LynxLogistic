// Forense de caídas del proceso. Ver informe "Sprint Operativo — Ajustes de
// UX y Flujo, Parte 1": el reporte de "el servidor se cae" nunca tuvo un
// stack trace capturado (el proceso corría en una terminal, sin log en
// disco) — la próxima vez que pase, esto deja constancia real en
// server/logs/crash.log: la excepción completa + qué request se estaba
// procesando en cada conexión activa al momento de morir.
const fs = require("fs");
const path = require("path");

const LOG_DIR = path.join(__dirname, "..", "logs");
const LOG_FILE = path.join(LOG_DIR, "crash.log");

try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
} catch (err) {
  console.error("[crashLog] No se pudo crear server/logs:", err.message);
}

// Ring buffer de los últimos requests en vuelo, por conexión — así un
// crash intermitente que no vuelve a pasar en la misma request igual deja
// "qué se estaba sirviendo" en el momento exacto de la excepción.
const MAX_INFLIGHT = 50;
const inflight = new Map(); // reqId -> { method, path, userId, startedAt }
let nextReqId = 1;

// Los tokens de seguimiento público son credenciales: nunca al log.
function safePath(url) {
  return String(url ?? "")
    .replace(/(\/v2\/public\/tracking\/)[^/?#]+/g, "$1:token")
    .replace(/(\/track\/)[^/?#]+/g, "$1:token");
}

function trackRequest(req) {
  const id = nextReqId++;
  inflight.set(id, {
    method: req.method,
    path: safePath(req.originalUrl),
    userId: req.user?.id ?? null,
    startedAt: new Date().toISOString(),
  });
  return id;
}

function untrackRequest(id) {
  inflight.delete(id);
}

function requestBreadcrumbMiddleware(req, res, next) {
  const id = trackRequest(req);
  res.on("finish", () => untrackRequest(id));
  res.on("close", () => untrackRequest(id));
  next();
}

function appendToLog(header, err) {
  const lines = [];
  lines.push(`\n===== ${header} — ${new Date().toISOString()} =====`);
  if (inflight.size) {
    lines.push(`Requests en vuelo al momento del error (${inflight.size}):`);
    for (const info of inflight.values()) {
      lines.push(`  - ${info.method} ${info.path} (user=${info.userId ?? "?"}, desde ${info.startedAt})`);
    }
  } else {
    lines.push("Sin requests en vuelo registrados al momento del error.");
  }
  lines.push(err?.stack || String(err));
  const text = lines.join("\n") + "\n";
  try {
    fs.appendFileSync(LOG_FILE, text);
  } catch (writeErr) {
    console.error("[crashLog] No se pudo escribir crash.log:", writeErr.message);
  }
}

// uptime corto (segundos, no minutos) en el exit -> murió apenas arrancar
// (ej. EADDRINUSE, error de bootstrap). uptime largo -> algo lo tumbó en
// pleno funcionamiento (ver informe "el proceso termina solo"). Las
// requests en vuelo son las MISMAS que trackea requestBreadcrumbMiddleware
// — si el proceso murió sirviendo algo, va a estar acá.
function installCrashHandlers() {
  process.on("exit", (code) => {
    try {
      const lines = [
        `\n===== process exit code=${code} — ${new Date().toISOString()} =====`,
        `pid=${process.pid} uptime=${process.uptime().toFixed(1)}s memoryRSS=${(process.memoryUsage().rss / 1024 / 1024).toFixed(1)}MB`,
      ];
      if (inflight.size) {
        lines.push(`Requests en vuelo al morir (${inflight.size}):`);
        for (const info of inflight.values()) {
          lines.push(`  - ${info.method} ${info.path} (user=${info.userId ?? "?"}, desde ${info.startedAt})`);
        }
      } else {
        lines.push("Sin requests en vuelo al momento de morir.");
      }
      fs.appendFileSync(LOG_FILE, lines.join("\n") + "\n");
    } catch {
      // proceso ya en salida, no hay mucho más para hacer acá
    }
  });
}

module.exports = { safePath, requestBreadcrumbMiddleware, appendToLog, installCrashHandlers, LOG_FILE };
