-- Catálogo del esquema (public y legacy), una línea por objeto: tablas,
-- vistas, columnas con tipo/nulidad/default, índices, restricciones,
-- funciones y triggers. Solo SELECT sobre el catálogo: se puede correr en
-- cualquier base, producción incluida.
--
--   psql "$DATABASE_URL" -X -f server/scripts/catalogo-esquema.sql > catalogo.txt
--
-- Lo usan scripts/verificar-esquema.sh y tests/schema-install-db.integration.test.js
-- para comparar la base que arma el repo con otra. El cuerpo de las funciones
-- se compara sin espacios de más (createDBlegacy y `sql` la escriben con
-- otra sangría). Correrlo con un usuario que vea todas las tablas:
-- information_schema solo muestra aquellas sobre las que tiene algún permiso.
\pset format unaligned
\pset tuples_only on
SELECT 'TABLE '||table_schema||'.'||table_name FROM information_schema.tables WHERE table_schema IN ('public','legacy') AND table_type='BASE TABLE'
UNION ALL
SELECT 'VIEW '||table_schema||'.'||table_name FROM information_schema.views WHERE table_schema IN ('public','legacy')
UNION ALL
SELECT 'COL '||table_schema||'.'||table_name||'.'||column_name||' '||
       CASE WHEN data_type='character varying' THEN 'varchar('||coalesce(character_maximum_length::text,'')||')'
            WHEN data_type='numeric' THEN 'numeric('||coalesce(numeric_precision::text,'')||','||coalesce(numeric_scale::text,'')||')'
            ELSE data_type END ||' null='||is_nullable||' def='||coalesce(regexp_replace(column_default,'nextval\(.*\)','nextval'),'')
  FROM information_schema.columns WHERE table_schema IN ('public','legacy')
UNION ALL
SELECT 'INDEX '||schemaname||'.'||indexname||' :: '||regexp_replace(indexdef,'^CREATE (UNIQUE )?INDEX \S+ ON ','\1') FROM pg_indexes WHERE schemaname IN ('public','legacy')
UNION ALL
SELECT 'CONS '||n.nspname||'.'||c.conrelid::regclass::text||' '||c.conname||' :: '||pg_get_constraintdef(c.oid)
  FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname IN ('public','legacy') AND c.contype<>'n'
UNION ALL
SELECT 'FUNC '||n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||') md5='||md5(btrim(regexp_replace(p.prosrc,'\s+',' ','g')))
  FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','legacy')
UNION ALL
SELECT 'TRIG '||event_object_schema||'.'||event_object_table||' '||trigger_name||' '||event_manipulation||' '||action_timing FROM information_schema.triggers WHERE event_object_schema IN ('public','legacy')
ORDER BY 1;
