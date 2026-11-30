# Tests de integración (`*-db.integration.test.js`)

Corren contra un Postgres **real**, con `node:test`. Se saltean solos
(`skip`, no fallan) si no hay `TEST_PG_HOST` en el ambiente — así es seguro
tenerlos en el repo aunque nadie los corra en CI.

## Entorno encontrado en esta máquina (24-nov-2026)

Hay un PostgreSQL 17 corriendo como servicio de Windows
(`postgresql-x64-17`, puerto 5432) con varias bases ya dedicadas a pruebas:
`lynx_integration_test`, `lynx_test_colectas`, `lynx_test_mvp`. Las tres
tienen el esquema base completo (`users`, `admin_data`, `postal_codes` con
datos, etc.) de ediciones anteriores del proyecto.

No hay Docker instalado en esta máquina: `docker-compose.yml` (que levanta
Postgres 10 en un contenedor) no es una opción acá. Si en otra máquina sí
hay Docker, esa es la vía más simple para un ambiente limpio desde cero.

## Cómo correrlos, sin credenciales en ningún lado

Las credenciales viven en `server/.env` (`POSTGRE_USERNAME`,
`POSTGRE_PASSWORD`, `HOST`, `POSTGRE_PORT`) — las de ahí sirven para
autenticarse contra el **servidor** Postgres, no apuntan necesariamente a la
base que vas a usar para testear. Elegí una base de prueba dedicada (nunca
la que usa tu entorno de desarrollo normal, nunca producción ni el
ambiente compartido de AWS Test) y pasá sus datos como `TEST_PG_*`:

```bash
# Desde server/, en Git Bash. No pegues la contraseña en la terminal ni en
# ningún archivo del repo: se lee de tu .env ya existente.
set -a; source <(grep -E '^(HOST|POSTGRE_USERNAME|POSTGRE_PASSWORD|POSTGRE_PORT)=' .env); set +a
export TEST_PG_HOST="$HOST"
export TEST_PG_USER="$POSTGRE_USERNAME"
export TEST_PG_PASSWORD="$POSTGRE_PASSWORD"
export TEST_PG_PORT="${POSTGRE_PORT:-5432}"
export TEST_PG_DB=lynx_integration_test   # o la base de prueba que uses

node --test tests/chat-db.integration.test.js
node --test tests/assistant-interno-db.integration.test.js   # usa chatService (handoffInterno)
```

## Qué garantiza cada test, para que esto sea seguro de repetir

- Cada `test(...)` corre dentro de `tx()`: `BEGIN`, crea las tablas del
  chat si hiciera falta (idempotente), y termina siempre con `ROLLBACK` —
  no deja ninguna fila, corras el archivo las veces que quieras.
- La **única** excepción es el test de archivado concurrente (necesita dos
  conexiones reales viéndose la una a la otra, así que no puede vivir
  adentro de una transacción que nunca se confirma): arma su propia base
  mínima con autocommit y la borra ella misma al final, a mano. Si se
  interrumpe a mitad de camino (Ctrl+C, crash), puede quedar un usuario
  `chat_...` suelto — verificar con `SELECT * FROM users WHERE username LIKE
  'chat_%'` y borrarlo a mano si aparece.
- Nunca se corre contra `lynx_dev` ni contra ninguna base que no sea
  explícitamente de prueba.

## Migración aplicada manualmente (24-nov-2026, Hito 2.1)

`server/migration.sql` completo se aplicó una vez, a mano, sobre
`lynx_integration_test` (no sobre las otras dos) para sumar
`chat_messages.reply_to_message_id` / `reply_preview` antes de correr estos
tests. Es la misma migración que ya corre sola en cualquier arranque normal
del servidor (`runMigration()`, en `index.js`): si alguna vez se arranca el
backend apuntando a una de estas bases, no hace falta repetir el paso a
mano.
