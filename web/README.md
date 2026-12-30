# Web pública

Webapp instalable (PWA) que muestra en directo por dónde va la procesión. La sirve el mismo
servidor (`server/main.ts`), así que no hay que desplegarla aparte.

- `index.html` + `app.js`: mapa general con todas las procesiones visibles y, al elegir una (`?p=id`), mapa con el recorrido, el tramo ya recorrido y la posición del paso;
  próximo punto con hora estimada, retraso, avisos y horario completo; botón
  «¿cuándo pasa cerca de mí?», que usa la ubicación del móvil.
- `push.js`: botón «Recibir notificaciones» de la procesión elegida; `sw.js` las muestra aunque la web esté cerrada.
- `qr.html`: genera el cartel con el código QR para imprimir y el PNG para la web de la Cofradía.
  Deja «Todas las procesiones» y el mismo QR servirá todos los años.
- `sw.js`: guarda la aplicación y el mapa ya visto para que abra al instante con poca cobertura.
- Mapa: OpenStreetMap con teselas de CARTO (gratis para uso no comercial). Leaflet y el
  generador de QR van incluidos en `vendor/`, sin dependencias externas.

Todas las rutas son relativas, así que funciona tanto en la raíz de un dominio como en una subruta.
