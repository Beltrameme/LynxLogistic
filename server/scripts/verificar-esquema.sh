#!/bin/bash
# Verifica el esquema del repo en un Postgres 10 descartable (la versión de
# producción) y, si se le pasa otra base, lo compara con ella. Correrlo antes
# de cada entrega de `server/sql` o `server/migration`.
#
#   server/scripts/verificar-esquema.sh                     # solo el repo
#   server/scripts/verificar-esquema.sh catalogo-prod.txt   # + contra un catálogo
#   server/scripts/verificar-esquema.sh 'postgres://…'      # + contra esa base
#
# Qué verifica del repo:
#   1. `sql` instala la base entera en una base vacía, en UNA transacción y
#      sin errores (como createDBcurrent).
#   2. El delta (`migration`) corre encima sin errores y no cambia nada: todo
#      lo que agrega tiene que estar también en `sql`.
#   3. El delta corrido otra vez no cambia nada (idempotente).
#   4. No hay restricciones duplicadas (_fkey1, _check1…: Postgres 10 las
#      vuelve a crear si van en un ADD COLUMN IF NOT EXISTS).
#
# La otra base: un catálogo hecho con
#   psql "$DATABASE_URL" -X -f server/scripts/catalogo-esquema.sql > catalogo-prod.txt
# (solo SELECT sobre el catálogo), o una URL, que se lee con una sesión de
# solo lectura. Muestra lo que está solo en la base y lo que está solo en el
# repo.
#
# Necesita Docker. Usa postgres:10.23-alpine (PG_IMAGE lo cambia) y borra el
# contenedor al terminar. Sale con 0 si todo coincide, 1 si falla el repo y
# 2 si el repo está bien pero difiere de la otra base.
set -u

DIR=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${PG_IMAGE:-postgres:10.23-alpine}
NAME=lynx-verificar-esquema-$$
WORK=$(mktemp -d)
trap 'docker rm -f "$NAME" >/dev/null 2>&1; rm -rf "$WORK"' EXIT

docker run -d --name "$NAME" -e POSTGRES_PASSWORD=verificar -e POSTGRES_USER=lynx -e POSTGRES_DB=lynx \
  -e TZ=America/Argentina/Buenos_Aires "$IMAGE" >/dev/null || exit 1
for _ in $(seq 1 60); do docker exec "$NAME" pg_isready -U lynx -d lynx >/dev/null 2>&1 && break; sleep 1; done
sleep 2
docker cp "$DIR/sql" "$NAME:/tmp/sql.sql"
docker cp "$DIR/migration" "$NAME:/tmp/migration.sql"
docker cp "$DIR/scripts/catalogo-esquema.sql" "$NAME:/tmp/catalogo.sql"

psql_file() { docker exec -e PGOPTIONS='-c client_min_messages=warning' "$NAME" psql -X -q -U lynx -d lynx -1 -v ON_ERROR_STOP=1 -f "$1"; }
catalog() { docker exec "$NAME" psql -X -U lynx -d lynx -f /tmp/catalogo.sql | LC_ALL=C sort > "$WORK/$1"; }

FAIL=0
echo "Postgres: $(docker exec "$NAME" psql -X -At -U lynx -d lynx -c 'SHOW server_version')"

if ! psql_file /tmp/sql.sql; then
  echo "FALLA: \`sql\` no corre en una base vacía (se deshizo entero)"; exit 1
fi
catalog A
echo "sql: instalado ($(grep -c '^TABLE ' "$WORK/A") tablas)"

for i in 1 2; do
  if ! psql_file /tmp/migration.sql; then
    echo "FALLA: el delta no corre (pasada $i)"; exit 1
  fi
  catalog "D$i"
done
if ! diff -u "$WORK/A" "$WORK/D1" > "$WORK/AB"; then
  echo "FALLA: el delta cambia el esquema que arma \`sql\` (falta en \`sql\` lo que tiene +):"; grep '^[-+][A-Z]' "$WORK/AB"; FAIL=1
else
  echo "delta: corre encima sin cambiar nada"
fi
if ! diff -u "$WORK/D1" "$WORK/D2" > "$WORK/BC"; then
  echo "FALLA: el delta no es idempotente (la segunda pasada cambia):"; grep '^[-+][A-Z]' "$WORK/BC"; FAIL=1
else
  echo "delta: idempotente"
fi
DUP=$(grep -E '^CONS \S+ \S+_(fkey|check)[0-9]+ ::' "$WORK/D2")
if [ -n "$DUP" ]; then
  echo "FALLA: restricciones duplicadas:"; echo "$DUP"; FAIL=1
fi
[ "$FAIL" = 0 ] || exit 1

[ $# -ge 1 ] || { echo "OK"; exit 0; }

if [ -f "$1" ]; then
  LC_ALL=C sort "$1" | grep -v '^\s*$' > "$WORK/OTRA"
else
  docker run --rm -i --network host -e PGOPTIONS='-c default_transaction_read_only=on' "$IMAGE" \
    psql "$1" -X -f - < "$DIR/scripts/catalogo-esquema.sql" > "$WORK/OTRA.raw" || { echo "No se pudo leer el catálogo de la otra base"; exit 1; }
  LC_ALL=C sort "$WORK/OTRA.raw" | grep -v '^\s*$' > "$WORK/OTRA"
fi
SOLO_BASE=$(LC_ALL=C comm -23 "$WORK/OTRA" "$WORK/D2")
SOLO_REPO=$(LC_ALL=C comm -13 "$WORK/OTRA" "$WORK/D2")
if [ -z "$SOLO_BASE$SOLO_REPO" ]; then
  echo "OK: el repo arma el mismo esquema que la otra base"; exit 0
fi
[ -n "$SOLO_BASE" ] && { echo "Solo en la otra base:"; echo "$SOLO_BASE"; }
[ -n "$SOLO_REPO" ] && { echo "Solo en el repo:"; echo "$SOLO_REPO"; }
exit 2
