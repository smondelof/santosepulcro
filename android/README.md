# App emisora (Android)

App mínima, sin dependencias externas, que lleva el móvil que acompaña al paso.
Lee el GPS en un servicio en primer plano (sigue funcionando con la pantalla apagada),
envía la posición cada 5–30 s y, si no hay cobertura, la guarda y la reenvía después.

## Instalar

1. En el móvil Android, abre `https://github.com/smondelof/santosepulcro/releases/tag/emisor`
   y descarga `emisor-santo-sepulcro.apk`.
2. Ábrelo y permite «instalar apps de origen desconocido» si lo pide.
3. En la app: elige la procesión (↻), escribe la clave del emisor (`EMITTER_TOKEN`),
   pulsa «Probar conexión y clave» y luego «Evitar que el ahorro de batería lo pare».
4. El día de la procesión: «INICIAR EMISIÓN». Acepta los permisos de ubicación y notificaciones.
5. «📷 Hacer foto» abre la cámara del móvil; al aceptar la foto se publica en la web de la procesión elegida
   (también sin emitir la posición). Sin cobertura espera en cola. El original se queda en la galería.

Para avisar al público durante la marcha, escribe el texto en «Aviso a quienes siguen la procesión»
y pulsa «Enviar aviso»: sale en la web y llega como notificación a los móviles que las tienen activadas.
Funciona aunque no se esté emitiendo, siempre que haya procesión y clave.

El APK lo compila GitHub Actions (`.github/workflows/android.yml`) en cada cambio de `android/`.
Las versiones nuevas se instalan encima de la anterior (misma clave de firma, `app/emisor.keystore`).
