# Servidor

Dos despliegues posibles con la misma API y la misma lógica (`src/`):

- **Cloudflare Workers** (recomendado): `cf/worker.ts` + `cf/procession.ts` (Durable Object con SQLite). Configuración en `../wrangler.toml`; ver el README principal.
- **Deno Deploy**: `main.ts` + Deno KV (abajo).

## Deno Deploy

Servidor en Deno con almacenamiento en **Deno KV**. Guarda recorrido, horario, avisos y rastro GPS,
calcula el avance y las horas estimadas de paso, reparte el estado por WebSocket y sirve la web
pública (`../web/public`). El tiempo real funciona aunque Deno Deploy reparta las conexiones
entre varias instancias, porque cada cambio se avisa con `kv.watch`.

## Publicar en Deno Deploy

1. En https://console.deno.com crea una aplicación y enlaza este repositorio de GitHub.
2. Punto de entrada (*entrypoint*): `server/main.ts`. No hace falta comando de compilación.
3. Crea una base de datos **Deno KV** (pestaña *Databases*) y asígnala a la aplicación.
4. En *Settings → Environment variables* añade `EMITTER_TOKEN` y `ADMIN_TOKEN` (claves que tú elijas).

Cada push a `main` se publica solo.

## En local

```bash
cd server
cp .env.example .env
deno task dev     # http://localhost:8000
deno task test    # pruebas del cálculo de avance y ETA
```

## API

Referencia completa en la cabecera de `main.ts`. Resumen:

- **Público:** `GET /api/processions`, `GET /api/overview` (todas las visibles a la vez), `GET /api/p/:id/state`, `/route`, `/track`, `/photos` (lista) y `/photos/:phid` (JPEG; `?thumb=1`, miniatura), WebSocket en `/api/p/:id/ws`.
- **Emisor** (`Authorization: Bearer EMITTER_TOKEN`): `POST /api/p/:id/positions` con una posición
  `{lat, lon, ts, acc, speed, heading, battery}` o un lote (lo acumulado sin cobertura).
  También `POST /notices {text, level}`, para avisar a los seguidores.
- **Notificaciones push** (solo en Cloudflare): `GET /api/push/key`, `POST` y `DELETE /api/p/:id/push`; tiempos en
  `GET`/`PUT /notify` (administración). Las claves VAPID se generan solas y se guardan en el Durable Object `__index`.
  Los envíos salen en tandas de 40 por el límite de peticiones del plan gratuito.
  `POST /api/p/:id/photos` con una foto `{id, ts, lat, lon, full, thumb}` (JPEG en base64; repetir el `id` no duplica).
- **Administración** (`Authorization: Bearer ADMIN_TOKEN`): `PUT /meta`, `PUT /route`,
  `POST /notices`, `DELETE /notices/:nid`, `DELETE /photos/:phid`, `POST /reset`.
  Con `hidden: true` en `/meta`, la procesión no sale en el mapa general.

## Horas estimadas

- Con hora prevista en al menos dos puntos: ETA = hora prevista + retraso actual.
- Sin horario: distancia restante / velocidad media de los últimos 10 minutos.
- Posiciones con precisión peor de 150 m se guardan pero no mueven el paso. Si el emisor
  no envía en 2 minutos, el estado indica `stale: true` («sin señal»).
