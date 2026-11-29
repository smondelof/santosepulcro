# Santo Sepulcro · Seguimiento de la procesión

Seguimiento en tiempo real del recorrido de las procesiones de la Cofradía Penitencial del Santo Sepulcro (Palencia).

| Pieza | Carpeta | Estado |
|---|---|---|
| Servidor (Cloudflare Workers, o Deno Deploy) | `server/` | Paso 1 |
| Web pública instalable (PWA) + QR | `web/` | Paso 2 (la sirve el mismo servidor) |
| App Android emisora de GPS | `android/` | Paso 3 |
| Panel de administración | `web/admin` | Paso 4 |

## Publicar en Cloudflare

1. *Workers y Pages* → *Crear* → **Importar un repositorio** → `santosepulcro`.
2. Deja la configuración que detecta (`wrangler.toml` en la raíz) y pulsa *Desplegar*.
3. En el Worker: *Configuración* → *Variables y secretos* → añade los secretos `EMITTER_TOKEN` y `ADMIN_TOKEN`.

Código del Worker en `server/cf/`. La versión para Deno Deploy (`server/main.ts`) comparte la misma lógica.
