<?php
declare(strict_types=1);
// Avance sobre el recorrido y horas estimadas de paso. Mismo cálculo que server/src/geo.ts.

const EARTH = 6371008.8; // radio medio terrestre (m)

function distance(array $a, array $b): float
{
    $h = sin(deg2rad($b['lat'] - $a['lat']) / 2) ** 2
        + cos(deg2rad($a['lat'])) * cos(deg2rad($b['lat'])) * sin(deg2rad($b['lon'] - $a['lon']) / 2) ** 2;
    return 2 * EARTH * asin(min(1, sqrt($h)));
}

/** Distancia acumulada en cada vértice del trazado. */
function cumulative(array $path): array
{
    $out = [0.0];
    for ($i = 1, $n = count($path); $i < $n; $i++) $out[] = $out[$i - 1] + distance($path[$i - 1], $path[$i]);
    return $out;
}

/** Punto más cercano de cada tramo: lista de [along, offset]. */
function candidates(array $p, array $path, array $cum): array
{
    $ky = EARTH * M_PI / 180;
    $kx = $ky * cos(deg2rad($p['lat']));
    $out = [];
    $bx = ($path[0]['lon'] - $p['lon']) * $kx;
    $by = ($path[0]['lat'] - $p['lat']) * $ky;
    for ($i = 0, $n = count($path) - 1; $i < $n; $i++) {
        $ax = $bx;
        $ay = $by;
        $bx = ($path[$i + 1]['lon'] - $p['lon']) * $kx;
        $by = ($path[$i + 1]['lat'] - $p['lat']) * $ky;
        $dx = $bx - $ax;
        $dy = $by - $ay;
        $len2 = $dx * $dx + $dy * $dy;
        $t = $len2 == 0 ? 0 : max(0, min(1, -($ax * $dx + $ay * $dy) / $len2));
        $out[] = [$cum[$i] + $t * ($cum[$i + 1] - $cum[$i]), hypot($ax + $t * $dx, $ay + $t * $dy)];
    }
    return $out;
}

/**
 * Proyecta un punto sobre el trazado. Con $hint (último avance conocido) se prefieren tramos
 * cercanos, para que un recorrido que se cruza a sí mismo no haga saltar la posición.
 */
function project(array $p, array $path, array $cum, ?float $hint = null): array
{
    if (!$path) return ['along' => 0.0, 'offset' => 0.0];
    if (count($path) === 1) return ['along' => 0.0, 'offset' => distance($p, $path[0])];
    $best = null;
    $bestScore = INF;
    foreach (candidates($p, $path, $cum) as [$along, $offset]) {
        $score = $offset;
        if ($hint !== null) {
            $d = $along - $hint;
            if ($d < -30) $score += (-$d - 30) * 2;
            elseif ($d > 400) $score += $d - 400;
        }
        if ($score < $bestScore) {
            $bestScore = $score;
            $best = ['along' => $along, 'offset' => $offset];
        }
    }
    return $best;
}

/** Sitúa los puntos destacados en su orden de marcha (la llegada queda al final aunque coincida con la salida). */
function project_in_order(array $pts, array $path, array $cum): array
{
    $prev = 0.0;
    $out = [];
    foreach ($pts as $p) {
        if (count($path) < 2) {
            $out[] = 0.0;
            continue;
        }
        $cands = candidates($p, $path, $cum);
        $g = min(array_column($cands, 1));
        $near = array_filter($cands, fn($c) => $c[1] <= $g + 25);
        $ahead = array_filter($near, fn($c) => $c[0] >= $prev - 5);
        $pick = null;
        $k = $ahead ? 0 : 1;
        foreach ($ahead ?: $near as $c) if ($pick === null || $c[$k] < $pick[$k]) $pick = $c;
        $prev = max($prev, $pick[0]);
        $out[] = $pick[0];
    }
    return $out;
}

/** Hora prevista interpolada en un punto a partir de los puntos con horario. */
function scheduled_at(float $along, array $sched): ?float
{
    $n = count($sched);
    if ($n < 2) return null;
    $i = 0;
    while ($i < $n - 2 && $along > $sched[$i + 1]['along']) $i++;
    [$a, $b] = [$sched[$i], $sched[$i + 1]];
    if ($b['along'] == $a['along']) return (float) $a['t'];
    return $a['t'] + (($along - $a['along']) / ($b['along'] - $a['along'])) * ($b['t'] - $a['t']);
}

/**
 * Avance y horas de paso. Con horario: hora prevista + retraso actual.
 * Sin horario: distancia restante / velocidad media de los últimos minutos.
 */
function compute_progress(array $route, ?array $pos, array $history, int $now, ?float $hint = null): ?array
{
    $path = $route['path'];
    if (count($path) < 2) return null;
    $int = fn($v) => $v === null ? null : (int) round($v);
    $cum = cumulative($path);
    $alongs = project_in_order($route['waypoints'], $path, $cum);
    $own = array_map(fn($w) => iso_ms($w['scheduled'] ?? null), $route['waypoints']);
    $sched = [];
    foreach ($own as $i => $t) if ($t !== null) $sched[] = ['along' => $alongs[$i], 't' => $t];
    usort($sched, fn($a, $b) => $a['along'] <=> $b['along']);

    $proj = $pos ? project($pos, $path, $cum, $hint) : null;
    $along = $proj['along'] ?? 0.0;

    $speed = null;
    if (count($history) >= 2) {
        [$first, $last] = [$history[0], $history[count($history) - 1]];
        $dt = ($last['ts'] - $first['ts']) / 1000;
        if ($dt >= 60) $speed = max(0, ($last['along'] - $first['along']) / $dt);
    }
    $delay = null;
    if ($proj && ($s = scheduled_at($along, $sched)) !== null) $delay = $pos['ts'] - $s;

    $wps = [];
    foreach ($route['waypoints'] as $i => $w) {
        $wa = $alongs[$i];
        $approx = $own[$i] === null;
        $t = $approx ? scheduled_at($wa, $sched) : $own[$i];
        $passed = $proj !== null && $along >= $wa - 15;
        $eta = null;
        if (!$passed) {
            if ($t !== null && $delay !== null) $eta = $t + $delay;
            elseif ($proj && $speed > 0.05) $eta = $now + ($wa - $along) / $speed * 1000;
            elseif ($t !== null) $eta = $t;
        }
        $o = [
            'id' => $w['id'], 'name' => $w['name'], 'lat' => $w['lat'], 'lon' => $w['lon'],
            'along' => $int($wa), 'scheduled' => $int($t), 'approx' => $approx && $t !== null,
            'eta' => $int($eta), 'passed' => $passed, 'poi' => !empty($w['poi']),
        ];
        foreach (['info', 'img'] as $k) if (!empty($w[$k])) $o[$k] = $w[$k];
        $wps[] = $o;
    }

    // Dónde debería ir ahora mismo según el horario.
    $planned = null;
    $n = count($sched);
    if ($n >= 2 && $now >= $sched[0]['t']) {
        if ($now >= $sched[$n - 1]['t']) $planned = $sched[$n - 1]['along'];
        else {
            $i = 0;
            while ($i < $n - 2 && $now > $sched[$i + 1]['t']) $i++;
            [$a, $b] = [$sched[$i], $sched[$i + 1]];
            $planned = $b['t'] === $a['t'] ? $b['along'] : $a['along'] + (($now - $a['t']) / ($b['t'] - $a['t'])) * ($b['along'] - $a['along']);
        }
    }
    return [
        'along' => $int($along),
        'total' => $int($cum[count($cum) - 1]),
        'offRoute' => $int($proj['offset'] ?? 0),
        'speed' => $speed === null ? null : round($speed, 2),
        'delayMs' => $int($delay),
        'plannedAlong' => $int($planned),
        'waypoints' => $wps,
    ];
}
