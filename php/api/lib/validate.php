<?php
declare(strict_types=1);
// Comprobación de los datos recibidos. Mismas reglas que server/src/validate.ts.

const ID_RE = '/^[a-z0-9][a-z0-9-]{0,39}$/D';
const PHOTO_RE = '/^[a-z0-9-]{8,40}$/D';
const MAX_PHOTOS = 300; // por procesión
const STATUSES = ['scheduled', 'live', 'paused', 'finished', 'cancelled'];

function is_num(mixed $v): bool
{
    return is_int($v) || (is_float($v) && is_finite($v));
}

function opt_num(mixed $v, float $min, float $max): int|float|null
{
    return is_num($v) && $v >= $min && $v <= $max ? $v : null;
}

function v_text(mixed $v, int $max): string
{
    return is_string($v) ? mb_substr(trim($v), 0, $max) : '';
}

function v_latlon(mixed $v, string $what): array
{
    if (!is_array($v) || !is_num($v['lat'] ?? null) || !is_num($v['lon'] ?? null) || abs($v['lat']) > 90 || abs($v['lon']) > 180)
        throw new BadRequest("$what: lat/lon no válidos");
    return ['lat' => (float) $v['lat'], 'lon' => (float) $v['lon']];
}

function v_positions(mixed $body): array
{
    $list = is_array($body) && array_is_list($body) ? $body : (is_array($body['positions'] ?? null) ? $body['positions'] : [$body]);
    if (!$list || count($list) > 2000) throw new BadRequest('entre 1 y 2000 posiciones');
    return array_map(function ($v) {
        $p = v_latlon($v, 'posición');
        $ts = $v['ts'] ?? null;
        if (!is_num($ts) || $ts < 1.6e12 || $ts > now_ms() + 60000) throw new BadRequest('posición: ts no válido (milisegundos)');
        return $p + [
            'ts' => (int) round($ts),
            'acc' => opt_num($v['acc'] ?? null, 0, 10000),
            'speed' => opt_num($v['speed'] ?? null, 0, 100),
            'heading' => opt_num($v['heading'] ?? null, 0, 360),
            'battery' => opt_num($v['battery'] ?? null, 0, 100),
        ];
    }, array_values($list));
}

function v_route(mixed $v): array
{
    $path = $v['path'] ?? null;
    if (!is_array($path) || count($path) < 2 || count($path) > 20000) throw new BadRequest('path: se necesitan entre 2 y 20000 puntos');
    $out = ['path' => [], 'waypoints' => []];
    foreach (array_values($path) as $i => $p) $out['path'][] = v_latlon($p, "path[$i]");
    $wps = is_array($v['waypoints'] ?? null) ? array_values($v['waypoints']) : [];
    if (count($wps) > 200) throw new BadRequest('demasiados puntos destacados');
    foreach ($wps as $i => $w) {
        $o = v_latlon($w, "waypoints[$i]");
        $name = v_text($w['name'] ?? null, 120);
        if ($name === '') throw new BadRequest("waypoints[$i]: falta name");
        $id = v_text($w['id'] ?? null, 40);
        $o += ['id' => $id !== '' ? $id : 'wp' . ($i + 1), 'name' => $name];
        if (isset($w['scheduled'])) {
            if (iso_ms($w['scheduled']) === null) throw new BadRequest("waypoints[$i]: scheduled debe ser fecha ISO");
            $o['scheduled'] = $w['scheduled'];
        }
        if (isset($w['img'])) {
            if (!is_string($w['img']) || strlen($w['img']) > 300 || preg_match('/^\s*(javascript|data):/i', $w['img'])) throw new BadRequest("waypoints[$i]: img no válida");
            if ($w['img'] !== '') $o['img'] = $w['img'];
        }
        if (($w['poi'] ?? null) === true) $o['poi'] = true;
        $info = v_text($w['info'] ?? null, 2000);
        if ($info !== '') $o['info'] = $info;
        $out['waypoints'][] = $o;
    }
    return $out;
}

function v_meta(mixed $v, array $prev): array
{
    $v = is_array($v) ? $v : [];
    $out = $prev;
    if (array_key_exists('name', $v)) {
        $out['name'] = v_text($v['name'], 120);
        if ($out['name'] === '') throw new BadRequest('name no válido');
    }
    if (array_key_exists('description', $v)) {
        if ($v['description'] !== null && !is_string($v['description'])) throw new BadRequest('description no válida');
        $out['description'] = v_text($v['description'], 3000);
        if ($out['description'] === '') unset($out['description']);
    }
    if (array_key_exists('startsAt', $v)) {
        if ($v['startsAt'] !== null && iso_ms($v['startsAt']) === null) throw new BadRequest('startsAt debe ser fecha ISO');
        $out['startsAt'] = $v['startsAt'];
        if ($v['startsAt'] === null) unset($out['startsAt']);
    }
    if (array_key_exists('status', $v)) {
        if (!in_array($v['status'], STATUSES, true)) throw new BadRequest('status: ' . implode(', ', STATUSES));
        $out['status'] = $v['status'];
    }
    if (array_key_exists('hidden', $v)) {
        if (!is_bool($v['hidden'])) throw new BadRequest('hidden no válido');
        unset($out['hidden']);
        if ($v['hidden']) $out['hidden'] = true;
    }
    return $out;
}

function v_notice(mixed $v): array
{
    $text = is_string($v['text'] ?? null) ? trim($v['text']) : '';
    if ($text === '' || mb_strlen($text) > 500) throw new BadRequest('text: entre 1 y 500 caracteres');
    return ['text' => $text, 'level' => ($v['level'] ?? null) === 'warning' ? 'warning' : 'info'];
}

function v_notify(mixed $v, array $prev): array
{
    $v = is_array($v) ? $v : [];
    $out = $prev;
    $int = function (mixed $x, int $min, int $max, string $what): int {
        if (!is_int($x) || $x < $min || $x > $max) throw new BadRequest("$what: entre $min y $max minutos");
        return $x;
    };
    if (isset($v['beforeStart'])) {
        if (!is_array($v['beforeStart']) || count($v['beforeStart']) > 10) throw new BadRequest('beforeStart: hasta 10 tiempos');
        $l = array_unique(array_map(fn($m) => $int($m, 1, 10080, 'Antes de la salida'), array_values($v['beforeStart'])));
        rsort($l);
        $out['beforeStart'] = $l;
    }
    if (isset($v['statusChanges'])) $out['statusChanges'] = $v['statusChanges'] === true;
    if (isset($v['everyMin'])) $out['everyMin'] = $v['everyMin'] === 0 ? 0 : $int($v['everyMin'], 5, 240, 'Cada cuánto');
    if (isset($v['points'])) {
        if (!in_array($v['points'], ['none', 'poi', 'all'], true)) throw new BadRequest('points: none, poi, all');
        $out['points'] = $v['points'];
    }
    if (isset($v['pointsLeadMin'])) $out['pointsLeadMin'] = $int($v['pointsLeadMin'], 1, 120, 'Antelación');
    return $out;
}

function v_sub(mixed $v): array
{
    $key = fn(mixed $x, int $len) => is_string($x) && strlen(unb64u($x)) === $len ? $x : throw new BadRequest('suscripción no válida');
    if (!is_array($v) || !is_push_endpoint($v['endpoint'] ?? null)) throw new BadRequest('suscripción no válida');
    return ['endpoint' => $v['endpoint'], 'p256dh' => $key($v['keys']['p256dh'] ?? null, 65), 'auth' => $key($v['keys']['auth'] ?? null, 16)];
}

/** {id, ts, lat?, lon?, full, thumb}, con las imágenes en base64. */
function v_photo(mixed $v): array
{
    if (!is_array($v) || !is_string($v['id'] ?? null) || !preg_match(PHOTO_RE, $v['id'])) throw new BadRequest('foto: id no válido');
    if (!is_num($v['ts'] ?? null) || $v['ts'] < 1.6e12) throw new BadRequest('foto: ts no válido (milisegundos)');
    $jpeg = function (string $k, int $max) use ($v): string {
        $s = $v[$k] ?? null;
        if (!is_string($s) || strlen($s) > ceil($max / 3) * 4 + 4) throw new BadRequest("$k: falta o es demasiado grande");
        $bin = base64_decode($s, true);
        if ($bin === false) throw new BadRequest("$k: base64 no válido");
        if (!str_starts_with($bin, "\xff\xd8\xff")) throw new BadRequest("$k: no es un JPEG");
        return $bin;
    };
    $ll = isset($v['lat']) || isset($v['lon']) ? v_latlon($v, 'foto') : ['lat' => null, 'lon' => null];
    return $ll + ['id' => $v['id'], 'ts' => min((int) round($v['ts']), now_ms()), 'full' => $jpeg('full', 1300000), 'thumb' => $jpeg('thumb', 60000)];
}
