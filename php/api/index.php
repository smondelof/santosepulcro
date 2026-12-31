<?php
// API de seguimiento de procesiones. Referencia de rutas en php/README.md.
declare(strict_types=1);
require __DIR__ . '/lib/boot.php';

function reply(string $json, int $status = 200, string $cache = 'no-store'): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header("Cache-Control: $cache");
    echo $json;
}

function auth(string ...$names): void
{
    $h = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
    $got = preg_replace('/^Bearer\s+/i', '', $h);
    foreach ($names as $n) {
        $t = config($n);
        if ($t !== '' && hash_equals($t, $got)) return;
    }
    throw new HttpError(401, 'No autorizado');
}

function body(): mixed
{
    if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > 2000000) throw new HttpError(413, 'Cuerpo demasiado grande');
    try {
        return json_decode((string) file_get_contents('php://input'), true, 32, JSON_THROW_ON_ERROR);
    } catch (JsonException) {
        throw new BadRequest('JSON no válido');
    }
}

/** Reparte notificaciones; si el servidor lo permite, con la respuesta ya entregada. */
function after(): void
{
    ignore_user_abort(true);
    $detached = function_exists('fastcgi_finish_request') && fastcgi_finish_request();
    try {
        tick($detached ? 20 : 4);
    } catch (Throwable $e) {
        error_log('procesion avisos: ' . $e->getMessage());
    }
}

function route_request(): void
{
    $m = $_SERVER['REQUEST_METHOD'];
    $path = rawurldecode((string) parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH));
    $base = rtrim(dirname($_SERVER['SCRIPT_NAME']), '/') . '/';
    $parts = explode('/', trim(str_starts_with($path, $base) ? substr($path, strlen($base)) : $path, '/'));
    $ok = to_json(['ok' => true]);

    if (count($parts) <= 2 && $m === 'GET') {
        switch (implode('/', $parts)) {
            case 'processions':
                reply(to_json(['list' => proc_list()]), 200, 'public, max-age=15');
                return;
            case 'overview':
                reply(cached('overview.json', 3, get_overview(...)));
                return;
            case 'push/key':
                reply(to_json(['key' => vapid()['publicKey']]));
                after(); // si el cron falla, los avisos salen con las visitas
                return;
            case 'admin-check':
                auth('admin_token');
                reply($ok);
                return;
            case 'emitter-check':
                auth('emitter_token');
                reply($ok);
                return;
            case 'health': // comprobación de la instalación
                auth('admin_token');
                q('SELECT 1 FROM kv LIMIT 1');
                write_file(LIVE_DIR . '/.test', '1');
                unlink(LIVE_DIR . '/.test');
                reply(to_json(['ok' => true, 'php' => PHP_VERSION, 'openssl' => strlen(unb64u(vapid()['publicKey'])) === 65, 'curl' => function_exists('curl_multi_init'), 'sqlite' => db()->query('SELECT sqlite_version()')->fetchColumn(), 'lastTick' => kv_get('lastTick')]));
                return;
        }
    }

    if ($parts[0] !== 'p' || !isset($parts[1])) throw new HttpError(404, 'No encontrado');
    $id = $parts[1];
    if (!preg_match(ID_RE, $id)) throw new BadRequest('id de procesión no válido (a-z, 0-9, -)');
    $sub = $parts[3] ?? '';

    switch ("$m " . ($parts[2] ?? 'state') . ($sub !== '' ? '/:sub' : '')) {
        case 'GET state':
            // Solo se guarda en archivo si existe, para no crear uno por cada dirección inventada.
            reply(is_file(LIVE_DIR . "/p-$id.json") || proc($id)['exists'] ? cached("p-$id.json", 3, fn() => get_state($id)) : to_json(get_state($id)));
            return;
        case 'GET route':
            reply(to_json(proc($id)['route']), 200, 'public, max-age=30');
            return;
        case 'GET track':
            reply(to_json(get_track($id, max(1, min(600, (int) ($_GET['step'] ?? 15))))), 200, 'public, max-age=5');
            return;
        case 'GET photos':
            reply(to_json(get_photos($id)));
            return;

        case 'POST positions':
            auth('emitter_token');
            reply(to_json(['ok' => true] + add_positions($id, v_positions(body()))));
            after();
            return;
        case 'POST photos':
            auth('emitter_token');
            add_photo($id, v_photo(body()));
            reply($ok, 201);
            return;

        case 'PUT meta':
            auth('admin_token');
            reply(to_json(set_meta($id, body())));
            after();
            return;
        case 'PUT route':
            auth('admin_token');
            set_route($id, v_route(body()));
            reply($ok);
            return;
        case 'POST push':
            subscribe($id, v_sub(body()));
            reply($ok, 201);
            return;
        case 'DELETE push':
            q('DELETE FROM subs WHERE pid = ? AND endpoint = ?', [$id, (string) (body()['endpoint'] ?? '')]);
            reply($ok);
            return;
        case 'GET notify':
            auth('admin_token');
            reply(to_json(proc($id)['notify'] + ['followers' => followers($id)]));
            return;
        case 'PUT notify':
            auth('admin_token');
            $cfg = v_notify(body(), proc($id)['notify']);
            save_field($id, 'notify', $cfg);
            reply(to_json($cfg + ['followers' => followers($id)]));
            return;
        case 'POST notices':
            auth('admin_token', 'emitter_token');
            reply(to_json(add_notice($id, v_notice(body()))), 201);
            after();
            return;
        case 'DELETE notices/:sub':
            auth('admin_token');
            if (!q('DELETE FROM notices WHERE pid = ? AND id = ?', [$id, $sub])->rowCount()) throw new HttpError(404, 'Aviso no encontrado');
            publish($id);
            reply($ok);
            return;
        case 'DELETE photos/:sub':
            auth('admin_token');
            if (!preg_match(PHOTO_RE, $sub) || !delete_photo($id, $sub)) throw new HttpError(404, 'Foto no encontrada');
            reply($ok);
            return;
        case 'POST reset':
            auth('admin_token');
            q('DELETE FROM positions WHERE pid = ?', [$id]);
            save_log($id, ['points' => []] + proc($id)['log']);
            publish($id);
            reply($ok);
            return;
    }
    throw new HttpError(404, 'No encontrado');
}

try {
    route_request();
} catch (HttpError $e) {
    reply(to_json(['error' => $e->getMessage()]), $e->status);
} catch (Throwable $e) {
    error_log('procesion: ' . $e->getMessage() . ' en ' . $e->getFile() . ':' . $e->getLine());
    reply(to_json(['error' => 'Error interno']), 500);
}
