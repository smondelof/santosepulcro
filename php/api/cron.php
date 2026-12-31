<?php
// Notificaciones automáticas. Programar en IONOS (Hosting → Cron Jobs) cada 5 minutos.
// No necesita clave: solo envía lo que toca, una vez, y no admite dos ejecuciones a la vez.
declare(strict_types=1);
require __DIR__ . '/lib/boot.php';
ignore_user_abort(true);
@set_time_limit(60);
header('Content-Type: text/plain; charset=utf-8');
try {
    tick(45, true);
    echo "ok\n";
} catch (Throwable $e) {
    error_log('procesion cron: ' . $e->getMessage());
    http_response_code(500);
    echo "error\n";
}
