# Servidor

Cloudflare Worker con un Durable Object por procesión (`Procession`, almacenamiento SQLite).
Guarda recorrido, horario, avisos y rastro GPS, calcula el avance y las horas estimadas de paso,
y reparte el estado a los espectadores por WebSocket (con hibernación, así miles de conexiones
abiertas no cuestan mientras no hay mensajes).

## Puesta en marcha

```bash
cd server
npm install
cp .dev.vars.example .dev.vars   # claves locales
npm run dev                      # http://localhost:8787
npm test                         # pruebas del cálculo de avance y ETA
```

## Despliegue

```bash
npx wrangler login               # o CLOUDFLARE_API_TOKEN en el entorno
npx wrangler secret put EMITTER_TOKEN
npx wrangler secret put ADMIN_TOKEN
npm run deploy
```

Al publicar la web pública, restringe `ALLOWED_ORIGINS` en `wrangler.toml` a su dominio.

## API

La referencia completa está en la cabecera de `src/index.ts`. Resumen:

- **Público:** `GET /api/processions`, `GET /api/p/:id/state`, `/route`, `/track`, WebSocket en `/api/p/:id/ws`.
- **Emisor** (`Authorization: Bearer EMITTER_TOKEN`): `POST /api/p/:id/positions` con una posición
  `{lat, lon, ts, acc, speed, heading, battery}` o un lote (lo acumulado sin cobertura).
- **Administración** (`Authorization: Bearer ADMIN_TOKEN`): `PUT /meta`, `PUT /route`,
  `POST /notices`, `DELETE /notices/:nid`, `POST /reset`, `PUT /api/active`.

## Horas estimadas

- Si el recorrido tiene hora prevista en al menos dos puntos: ETA = hora prevista + retraso actual
  (el retraso se mide comparando dónde está el paso con dónde debería estar según el horario).
- Si no hay horario: distancia restante / velocidad media de los últimos 10 minutos.
- Posiciones con precisión peor de 150 m se guardan pero no mueven el paso. Si el emisor
  no envía en 2 minutos, el estado indica `stale: true` ("señal perdida").
