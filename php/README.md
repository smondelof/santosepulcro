# Servidor para santosepulcro.com (PHP + SQLite)

Todo en el alojamiento de la Cofradía: la web, el panel, la API y los datos. Sustituye a Cloudflare.
Requiere PHP 8.1 o posterior con `pdo_sqlite`, `openssl` y `curl`. No usa MySQL ni toca WordPress.

## Instalar

1. `./php/build.sh` crea `dist/procesion.zip`.
2. Sube la carpeta `procesion` dentro de `sanpablo` (desarrollo) o de la carpeta principal (producción).
3. En `procesion/api/`, copia `config.example.php` como `config.php` y pon las dos claves.
4. Comprueba con la clave del panel: `curl -H "Authorization: Bearer CLAVE" https://santosepulcro.com/sanpablo/procesion/api/health`.
5. En IONOS, programa un *cron job* cada 5 minutos que llame a `…/procesion/api/cron.php`. Envía los avisos previos a la salida.
6. En la app Android, cambia el servidor a `https://santosepulcro.com/sanpablo/procesion`.

**Actualizar:** sube de nuevo la carpeta. El ZIP no incluye `config.php`, `datos/` ni `live/`, así que no se pierden: no los borres.

**Pasar de desarrollo a producción:** copia la carpeta `procesion` entera (con `config.php` y `datos/`) a la carpeta principal,
apunta allí el cron y la app. Los móviles que activaron notificaciones en desarrollo tienen que activarlas en la dirección nueva.

## Cómo funciona

- `api/datos/procesion.sqlite`: la base de datos, un solo archivo. Se crea sola y está cerrada al público. Copia de seguridad: descargar ese archivo y `api/live/photos/`.
- `api/live/`: el estado de cada procesión en JSON y las fotos. Se rehacen con cada cambio y Apache los sirve sin ejecutar PHP, así que muchos móviles a la vez no cargan el servidor.
- En lugar de WebSocket, la web consulta esos archivos cada 6 segundos con la procesión en marcha y cada 20 en reposo.
- Las notificaciones se reparten al llegar posiciones del emisor, al publicar un aviso y con el cron.

La API es la misma que la de `server/` (referencia en `server/cf/worker.ts`), sin WebSocket y con `GET /api/health` (administración).

Pruebas: `php php/test/test.php`.
