<?php
declare(strict_types=1);
// Procesiones, posiciones, avisos y fotos. Mismo comportamiento que server/cf/procession.ts.

const STALE_MS = 2 * 60000; // sin datos del emisor durante 2 min: señal perdida
const SPEED_WINDOW_MS = 10 * 60000;
const MAX_ACC = 150; // posiciones con peor precisión no mueven el paso
const MAX_SUBS = 20000;

function proc(string $id): array
{
    $r = q('SELECT * FROM procs WHERE id = ?', [$id])->fetch() ?: [];
    $j = fn(string $k) => isset($r[$k]) ? json_decode($r[$k], true) : null;
    return [
        'exists' => isset($r['meta']),
        'meta' => $j('meta') ?? ['name' => $id, 'status' => 'scheduled'],
        'route' => $j('route') ?? ['path' => [], 'waypoints' => []],
        'routeVer' => (int) ($r['route_ver'] ?? 0),
        'notify' => ($j('notify') ?? []) + DEFAULT_NOTIFY,
        'log' => ($j('log') ?? []) + EMPTY_LOG,
    ];
}

/** Guarda un campo JSON de la procesión y la crea si no existe. */
function save_field(string $id, string $col, mixed $v): void
{
    q("INSERT INTO procs (id, $col) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET $col = excluded.$col", [$id, to_json($v)]);
}

function save_log(string $id, array $log): void
{
    save_field($id, 'log', $log);
}

/** Lista de procesiones por fecha de salida. */
function proc_list(): array
{
    $out = [];
    foreach (q('SELECT id, meta FROM procs WHERE meta IS NOT NULL')->fetchAll() as $r) {
        $m = json_decode($r['meta'], true);
        $out[] = ['id' => $r['id']] + array_intersect_key($m, ['name' => 1, 'status' => 1, 'startsAt' => 1, 'hidden' => 1]);
    }
    usort($out, fn($a, $b) => [iso_ms($a['startsAt'] ?? null) ?? 0, $a['id']] <=> [iso_ms($b['startsAt'] ?? null) ?? 0, $b['id']]);
    return $out;
}

function latest(string $id): ?array
{
    $r = q('SELECT * FROM positions WHERE pid = ? AND (acc IS NULL OR acc <= ' . MAX_ACC . ') ORDER BY ts DESC LIMIT 1', [$id])->fetch();
    if (!$r) return null;
    $p = ['lat' => (float) $r['lat'], 'lon' => (float) $r['lon'], 'ts' => (int) $r['ts']];
    foreach (['acc', 'speed', 'heading', 'battery', 'along'] as $k) if ($r[$k] !== null) $p[$k] = (float) $r[$k];
    return $p;
}

function get_notices(string $id): array
{
    return array_map(
        fn($r) => ['id' => $r['id'], 'text' => $r['text'], 'level' => $r['level'], 'createdAt' => (int) $r['created']],
        q('SELECT * FROM notices WHERE pid = ? ORDER BY n DESC LIMIT 50', [$id])->fetchAll(),
    );
}

function get_state(string $id): array
{
    $now = now_ms();
    $p = proc($id);
    $pos = latest($id);
    $along = $pos['along'] ?? null;
    $hist = [];
    if ($pos) {
        unset($pos['along']);
        foreach (q('SELECT ts, along FROM positions WHERE pid = ? AND along IS NOT NULL AND ts BETWEEN ? AND ? ORDER BY ts', [$id, $pos['ts'] - SPEED_WINDOW_MS, $pos['ts']])->fetchAll() as $r)
            $hist[] = ['ts' => (int) $r['ts'], 'along' => (float) $r['along']];
    }
    $ph = q('SELECT COUNT(*) AS n, COALESCE(MAX(added), 0) AS last FROM photos WHERE pid = ?', [$id])->fetch();
    return [
        'id' => $id,
        'meta' => $p['meta'],
        'position' => $pos,
        'progress' => compute_progress($p['route'], $pos, $hist, $now, $along),
        'notices' => get_notices($id),
        'photosVer' => "{$ph['n']}-{$ph['last']}",
        'routeVer' => $p['routeVer'],
        'stale' => !$pos || $now - $pos['ts'] > STALE_MS,
        'serverTime' => $now,
    ];
}

/** Resumen de todas las procesiones visibles, para el mapa general. */
function get_overview(): array
{
    $list = [];
    foreach (proc_list() as $e) {
        if (!empty($e['hidden'])) continue;
        $s = get_state($e['id']);
        $next = null;
        foreach ($s['progress']['waypoints'] ?? [] as $w)
            if (!$w['passed'] && ($next === null || $w['along'] < $next['along'])) $next = $w;
        $n = $s['notices'][0] ?? null;
        $pos = $s['position'];
        $o = ['id' => $e['id'], 'name' => $s['meta']['name'], 'status' => $s['meta']['status']];
        if (isset($s['meta']['startsAt'])) $o['startsAt'] = $s['meta']['startsAt'];
        $list[] = $o + [
            'position' => $pos ? ['lat' => $pos['lat'], 'lon' => $pos['lon'], 'ts' => $pos['ts']] : null,
            'stale' => $s['stale'],
            'delayMs' => $s['progress']['delayMs'] ?? null,
            'next' => $next ? ['name' => $next['name'], 'eta' => $next['eta']] : null,
            'notice' => $n ? ['text' => $n['text'], 'level' => $n['level']] : null,
        ];
    }
    return ['list' => $list, 'serverTime' => now_ms()];
}

/**
 * Deja el estado en archivos que Apache sirve directamente, sin PHP ni base de datos.
 * Se llama tras cada cambio; así miles de móviles pueden consultar sin cargar el servidor.
 */
function publish(string $id): void
{
    write_file(LIVE_DIR . "/p-$id.json", to_json(get_state($id)));
    write_file(LIVE_DIR . '/overview.json', to_json(get_overview()));
}

/** Contenido de un archivo publicado; si tiene más de $ttl segundos, lo rehace una sola petición a la vez. */
function cached(string $name, float $ttl, callable $make): string
{
    $f = LIVE_DIR . "/$name";
    clearstatcache(true, $f);
    $has = is_file($f);
    if ($has && time() - filemtime($f) < $ttl) return (string) file_get_contents($f);
    if (!is_dir(LIVE_DIR)) @mkdir(LIVE_DIR, 0755, true);
    $lock = @fopen(LIVE_DIR . '/.lock-' . $name, 'c');
    if ($has && $lock && !flock($lock, LOCK_EX | LOCK_NB)) return (string) file_get_contents($f);
    $data = to_json($make());
    write_file($f, $data);
    if ($lock) fclose($lock);
    return $data;
}

/** Recibe posiciones; el emisor reenvía en lote las que acumuló sin cobertura. */
function add_positions(string $id, array $list): array
{
    $p = proc($id);
    $path = $p['route']['path'];
    $cum = count($path) >= 2 ? cumulative($path) : null;
    $hint = latest($id)['along'] ?? null;
    usort($list, fn($a, $b) => $a['ts'] <=> $b['ts']);
    $n = 0;
    transaction(function () use ($id, $list, $path, $cum, &$hint, &$n) {
        foreach ($list as $x) {
            $along = null;
            if ($cum && ($x['acc'] === null || $x['acc'] <= MAX_ACC)) $along = $hint = project($x, $path, $cum, $hint)['along'];
            $n += q('INSERT OR IGNORE INTO positions (pid, ts, lat, lon, acc, speed, heading, battery, along) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [$id, $x['ts'], $x['lat'], $x['lon'], $x['acc'], $x['speed'], $x['heading'], $x['battery'], $along])->rowCount();
        }
    });
    if ($n) publish($id);
    return ['accepted' => $n, 'status' => $p['meta']['status']];
}

/** Rastro recorrido, reducido a un punto cada $step segundos. */
function get_track(string $id, int $step): array
{
    $out = [];
    $slot = null;
    foreach (q('SELECT ts, lat, lon FROM positions WHERE pid = ? AND (acc IS NULL OR acc <= ' . MAX_ACC . ') ORDER BY ts', [$id])->fetchAll() as $r) {
        $k = intdiv((int) $r['ts'], $step * 1000);
        if ($k === $slot) continue;
        $slot = $k;
        $out[] = [(int) $r['ts'], (float) $r['lat'], (float) $r['lon']];
    }
    return $out;
}

function set_meta(string $id, mixed $patch): array
{
    $p = proc($id);
    $meta = v_meta($patch, $p['meta']);
    save_field($id, 'meta', $meta);
    [$from, $to] = [$p['meta']['status'], $meta['status']];
    // Empieza la marcha: los puntos vuelven a avisarse y el estado periódico cuenta desde ahora.
    if ($to === 'live' && !is_moving($from)) save_log($id, ['points' => [], 'lastEvery' => now_ms()] + $p['log']);
    $m = status_message($meta['name'], $from, $to);
    if ($m && empty($meta['hidden']) && $p['notify']['statusChanges']) enqueue($id, $m);
    publish($id);
    return $meta;
}

function set_route(string $id, array $route): void
{
    save_field($id, 'route', $route);
    q('UPDATE procs SET route_ver = ? WHERE id = ?', [now_ms(), $id]);
    // Recalcula el avance de las posiciones ya guardadas con el nuevo trazado.
    $cum = cumulative($route['path']);
    $hint = null;
    $rows = q('SELECT ts, lat, lon, acc FROM positions WHERE pid = ? ORDER BY ts', [$id])->fetchAll();
    transaction(function () use ($id, $route, $rows, $cum, $hint) {
        foreach ($rows as $r) {
            $along = null;
            if ($r['acc'] === null || $r['acc'] <= MAX_ACC) $along = $hint = project(['lat' => (float) $r['lat'], 'lon' => (float) $r['lon']], $route['path'], $cum, $hint)['along'];
            q('UPDATE positions SET along = ? WHERE pid = ? AND ts = ?', [$along, $id, $r['ts']]);
        }
    });
    publish($id);
}

function add_notice(string $id, array $n): array
{
    $n = $n + ['id' => bin2hex(random_bytes(4)), 'createdAt' => now_ms()];
    q('INSERT INTO notices (pid, id, text, level, created) VALUES (?, ?, ?, ?, ?)', [$id, $n['id'], $n['text'], $n['level'], $n['createdAt']]);
    enqueue($id, notice_message(proc($id)['meta']['name'], $n));
    publish($id);
    return $n;
}

function photo_file(string $id, string $phid, bool $thumb = false): string
{
    return LIVE_DIR . "/photos/$id/$phid" . ($thumb ? '.t' : '') . '.jpg';
}

function get_photos(string $id): array
{
    return array_map(
        fn($r) => ['id' => $r['id'], 'ts' => (int) $r['ts']] + ($r['lat'] === null ? [] : ['lat' => (float) $r['lat'], 'lon' => (float) $r['lon']]),
        q('SELECT id, ts, lat, lon FROM photos WHERE pid = ? ORDER BY ts DESC', [$id])->fetchAll(),
    );
}

/** Repetir el mismo id no duplica la foto. */
function add_photo(string $id, array $p): void
{
    if (q('SELECT 1 FROM photos WHERE pid = ? AND id = ?', [$id, $p['id']])->fetchColumn()) return;
    if ((int) q('SELECT COUNT(*) FROM photos WHERE pid = ?', [$id])->fetchColumn() >= MAX_PHOTOS) throw new HttpError(409, 'Límite de ' . MAX_PHOTOS . ' fotos alcanzado');
    write_file(photo_file($id, $p['id']), $p['full']);
    write_file(photo_file($id, $p['id'], true), $p['thumb']);
    q('INSERT OR IGNORE INTO photos (pid, id, ts, added, lat, lon) VALUES (?, ?, ?, ?, ?, ?)', [$id, $p['id'], $p['ts'], now_ms(), $p['lat'], $p['lon']]);
    publish($id);
}

function delete_photo(string $id, string $phid): bool
{
    if (!q('DELETE FROM photos WHERE pid = ? AND id = ?', [$id, $phid])->rowCount()) return false;
    @unlink(photo_file($id, $phid));
    @unlink(photo_file($id, $phid, true));
    publish($id);
    return true;
}

function subscribe(string $id, array $s): void
{
    if (!proc($id)['exists']) throw new HttpError(404, 'Procesión no encontrada');
    if (followers($id) >= MAX_SUBS) throw new HttpError(503, 'No se admiten más suscripciones');
    q('INSERT INTO subs (pid, endpoint, p256dh, auth) VALUES (?, ?, ?, ?) ON CONFLICT (pid, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth',
        [$id, $s['endpoint'], $s['p256dh'], $s['auth']]);
}
