# Santo Sepulcro · Seguimiento de la procesión

Seguimiento en tiempo real del recorrido de las procesiones de la Cofradía Penitencial del Santo Sepulcro (Palencia).

| Pieza | Dónde | Dirección |
|---|---|---|
| Web pública instalable (PWA) | `web/public/` | `/` |
| Cartel con código QR | `web/public/qr.html` | `/qr.html` |
| Panel de administración | `web/public/admin/` | `/admin/` |
| Servidor (Cloudflare Workers; alternativa Deno Deploy) | `server/` | `/api/…` |
| App Android emisora de GPS | `android/` | [Descargar APK](https://github.com/smondelof/santosepulcro/releases/tag/emisor) |

## Cómo se usa

1. **Panel** (`/admin/`, clave `ADMIN_TOKEN`): crea la procesión, dibuja el recorrido (o importa un GPX),
   añade los puntos destacados con su hora prevista y márcala como «la que abre la web».
2. **Móvil emisor**: instala el APK, elige la procesión, pon la clave `EMITTER_TOKEN` e «Iniciar emisión».
3. Al salir la procesión, en el panel pon el estado **En directo**. Al terminar, **Finalizada**.
4. **Público**: escanea el QR (`/qr.html`) y ve el paso en directo, las horas estimadas y los avisos.

## Publicar en Cloudflare

1. *Workers y Pages* → *Crear* → **Importar un repositorio** → `santosepulcro`.
2. Deja la configuración que detecta (`wrangler.toml` en la raíz) y pulsa *Desplegar*.
3. En el Worker: *Configuración* → *Variables y secretos* → añade los secretos `EMITTER_TOKEN` y `ADMIN_TOKEN`.

Cada cambio en `main` se publica solo.
