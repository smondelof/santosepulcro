# Santo Sepulcro · Seguimiento de la procesión

Seguimiento en tiempo real del recorrido de las procesiones de la Cofradía Penitencial del Santo Sepulcro (Palencia).

| Pieza | Carpeta | Estado |
|---|---|---|
| Servidor (Cloudflare Worker + Durable Objects) | `server/` | Paso 1 |
| Web pública instalable (PWA) + QR | `web/` | Paso 2 (la sirve el mismo Worker) |
| App Android emisora de GPS | `android/` | Paso 3 |
| Panel de administración | `web/admin` | Paso 4 |
