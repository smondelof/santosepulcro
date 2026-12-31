# Santo Sepulcro · Seguimiento de la procesión

Seguimiento en tiempo real del recorrido de las procesiones de la Cofradía Penitencial del Santo Sepulcro (Palencia).

| Pieza | Dónde | Dirección |
|---|---|---|
| Web pública instalable (PWA) | `web/public/` | `/` |
| Cartel con código QR | `web/public/qr.html` | `/qr.html` |
| Panel de administración | `web/public/admin/` | `/admin/` |
| Servidor para santosepulcro.com (PHP + SQLite) | `php/` | `/api/…` |
| Servidor anterior (Cloudflare Workers, Deno Deploy) | `server/` | `/api/…` |
| App Android emisora de GPS | `android/` | [Descargar APK](https://github.com/smondelof/santosepulcro/releases/tag/emisor) |

## Cómo se usa

1. **Panel** (`/admin/`, clave `ADMIN_TOKEN`): crea la procesión, dibuja el recorrido (o importa un GPX),
   añade los puntos destacados con su hora prevista y déjala «Visible en la web». Puede haber varias a la vez.
2. **Móvil emisor**: instala el APK, elige la procesión que acompaña (un móvil por procesión), pon la clave `EMITTER_TOKEN` e «Iniciar emisión».
   Con «📷 Hacer foto», las fotos del recorrido aparecen al momento en los móviles que siguen esa procesión; se pueden quitar desde el panel.
3. Al salir la procesión, en el panel pon el estado **En directo**. Al terminar, **Finalizada**.
4. **Público**: escanea el QR (`/qr.html`) y ve todas las procesiones en el mapa. Al elegir una,
   la sigue en directo con sus horas estimadas y avisos; «‹ Todas» vuelve al mapa general.
5. **Notificaciones**: en la web, al elegir una procesión, «🔔 Recibir notificaciones». En el panel, pestaña *Avisos*,
   se configuran los tiempos (antes de la salida, estado cada cierto rato, cercanía a los puntos y cambios de estado).
   Los avisos propios se envían desde el panel o desde la app del emisor. En iPhone hay que instalar antes la web (iOS 16.4 o posterior).

## Publicar en santosepulcro.com

Instrucciones en [`php/README.md`](php/README.md).

## Publicar en Cloudflare (anterior)

1. *Workers y Pages* → *Crear* → **Importar un repositorio** → `santosepulcro`.
2. Deja la configuración que detecta (`wrangler.toml` en la raíz) y pulsa *Desplegar*.
3. En el Worker: *Configuración* → *Variables y secretos* → añade los secretos `EMITTER_TOKEN` y `ADMIN_TOKEN`.

Cada cambio en `main` se publica solo.
