<?php
// Copia este archivo como config.php y rellénalo. No lo subas al repositorio.
return [
    'admin_token' => '',   // clave del panel de administración
    'emitter_token' => '', // clave de la app emisora

    // Base de datos SQLite: un único archivo, que se crea solo. Para una copia de seguridad basta con descargarlo.
    // Vacío = api/datos/procesion.sqlite (carpeta cerrada al público).
    'db_file' => '',

    'site' => 'https://santosepulcro.com', // identifica al remitente de las notificaciones
];
