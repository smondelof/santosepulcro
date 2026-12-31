<?php
declare(strict_types=1);
// Qué notificaciones automáticas tocan en cada momento. Mismos textos que server/src/notify.ts.

const DEFAULT_NOTIFY = ['beforeStart' => [60, 15], 'statusChanges' => true, 'everyMin' => 30, 'points' => 'none', 'pointsLeadMin' => 10];
const EMPTY_LOG = ['start' => [], 'points' => [], 'lastEvery' => 0];
const MIN = 60000;
const GRACE = 10 * MIN; // el cron pasa cada 5 minutos: un aviso de salida más atrasado ya no se envía

function hhmm(int $ms): string
{
    return (new DateTimeImmutable('@' . intdiv($ms, 1000)))->setTimezone(new DateTimeZone('Europe/Madrid'))->format('H:i');
}

function mins(int $ms): string
{
    $m = max(1, (int) round(abs($ms) / MIN));
    if ($m < 60) return "$m min";
    $h = intdiv($m, 60);
    return $m % 60 ? "$h h " . $m % 60 . ' min' : "$h h";
}

function is_moving(string $status): bool
{
    return $status === 'live' || $status === 'paused';
}

/** Avisos automáticos que tocan en $now y memoria actualizada: [mensajes, memoria]. */
function due_messages(array $s, array $cfg, array $log, int $now): array
{
    $out = [];
    $meta = $s['meta'];
    if (!empty($meta['hidden'])) return [$out, $log];
    $at = iso_ms($meta['startsAt'] ?? null);

    if ($meta['status'] === 'scheduled' && $at !== null) {
        // Si coinciden varios, un solo mensaje.
        $due = array_filter($cfg['beforeStart'], fn($m) => $now >= $at - $m * MIN && $now < min($at, $at - $m * MIN + GRACE) && !in_array("$at|$m", $log['start'], true));
        if ($due) {
            $log['start'] = array_slice([...$log['start'], ...array_map(fn($m) => "$at|$m", array_values($due))], -20);
            $out[] = ['title' => $meta['name'], 'body' => 'Sale a las ' . hhmm($at) . ' (faltan ' . mins($at - $now) . ').', 'tag' => 'salida', 'topic' => 'salida', 'ttl' => max(60, (int) round(($at - $now) / 1000)), 'urgency' => 'high'];
        }
    }

    // Con la señal perdida no se informa de la marcha: los datos serían antiguos.
    if (is_moving($meta['status']) && $s['position'] && $s['progress'] && !$s['stale']) {
        $ahead = array_values(array_filter($s['progress']['waypoints'], fn($w) => !$w['passed']));
        usort($ahead, fn($a, $b) => $a['along'] <=> $b['along']);
        $when = fn($w) => $w['eta'] ? ($w['eta'] <= $now ? ' en breve' : ' hacia las ' . hhmm($w['eta'])) : '';

        if ($cfg['points'] !== 'none' && $meta['status'] === 'live') {
            $near = array_values(array_filter($ahead, fn($w) => ($cfg['points'] === 'all' || $w['poi']) && $w['eta'] !== null && $w['eta'] - $now <= $cfg['pointsLeadMin'] * MIN && !in_array($w['id'], $log['points'], true)));
            if ($near) {
                array_push($log['points'], ...array_column($near, 'id'));
                $out[] = ['title' => $meta['name'], 'body' => 'Se acerca a ' . implode(' · ', array_map(fn($w) => $w['name'] . $when($w), array_slice($near, 0, 3))) . '.', 'tag' => 'punto', 'topic' => 'punto', 'ttl' => 600, 'urgency' => 'high'];
            }
        }
        if ($cfg['everyMin'] > 0 && $now - $log['lastEvery'] >= $cfg['everyMin'] * MIN) {
            $log['lastEvery'] = $now;
            $d = $s['progress']['delayMs'];
            $body = ($meta['status'] === 'paused' ? 'Está detenida. ' : '')
                . ($ahead ? "Próximo punto: {$ahead[0]['name']}" . $when($ahead[0]) . '.' : 'Llegando al final del recorrido.')
                . ($d === null ? '' : (abs($d) < 2 * MIN ? ' Va en hora.' : ' Lleva ' . mins($d) . ' de ' . ($d > 0 ? 'retraso' : 'adelanto') . '.'));
            $out[] = ['title' => $meta['name'], 'body' => $body, 'tag' => 'estado', 'topic' => 'estado', 'ttl' => 600, 'urgency' => 'normal'];
        }
    }
    return [$out, $log];
}

/** Aviso por cambio de estado, o null si ese cambio no se anuncia. */
function status_message(string $name, string $from, string $to): ?array
{
    if ($from === $to || $to === 'scheduled') return null;
    $text = [
        'live' => $from === 'paused' ? 'La procesión reanuda la marcha.' : 'La procesión ha comenzado. Síguela en directo.',
        'paused' => 'La procesión se ha detenido.',
        'finished' => 'La procesión ha finalizado su recorrido.',
        'cancelled' => 'La procesión se ha suspendido.',
    ][$to];
    return ['title' => $name, 'body' => $text, 'tag' => 'estado', 'ttl' => 7200, 'urgency' => 'high'];
}

function notice_message(string $name, array $n): array
{
    return ['title' => $n['level'] === 'warning' ? "⚠ $name" : $name, 'body' => $n['text'], 'tag' => "aviso-{$n['id']}", 'ttl' => 4 * 3600, 'urgency' => 'high'];
}

function enqueue(string $pid, array $m): void
{
    if (followers($pid) > 0) q('INSERT INTO outbox (pid, msg, created) VALUES (?, ?, ?)', [$pid, to_json($m), now_ms()]);
}

function followers(string $pid): int
{
    return (int) q('SELECT COUNT(*) FROM subs WHERE pid = ?', [$pid])->fetchColumn();
}

/**
 * Prepara los avisos automáticos y reparte los pendientes durante $budget segundos como mucho.
 * La llaman el cron, el emisor al enviar posiciones y el panel al publicar un aviso.
 */
function tick(float $budget, bool $force = false): void
{
    $end = microtime(true) + $budget;
    $due = $force || now_ms() - (int) kv_get('lastTick') >= MIN;
    if (!$due && !q('SELECT 1 FROM outbox LIMIT 1')->fetchColumn()) return;
    $lock = fopen(dirname(db_file()) . '/.tick.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) return; // ya lo hace otra petición
    try {
        if ($due) {
            kv_set('lastTick', now_ms());
            foreach (q('SELECT DISTINCT p.id FROM procs p JOIN subs s ON s.pid = p.id')->fetchAll(PDO::FETCH_COLUMN) as $pid) {
                $p = proc($pid);
                [$msgs, $log] = due_messages(get_state($pid), $p['notify'], $p['log'], now_ms());
                if (!$msgs) continue;
                save_log($pid, $log);
                foreach ($msgs as $m) enqueue($pid, $m);
            }
        }
        while (microtime(true) < $end && deliver()) ;
    } finally {
        fclose($lock);
    }
}

/** Reparte una tanda del mensaje más antiguo. Devuelve false si no queda nada. */
function deliver(int $batch = 100): bool
{
    $row = q('SELECT * FROM outbox ORDER BY id LIMIT 1')->fetch();
    if (!$row) return false;
    $m = json_decode($row['msg'], true);
    $ttl = $m['ttl'] - intdiv(now_ms() - (int) $row['created'], 1000);
    $subs = $ttl > 0 ? q('SELECT id, endpoint, p256dh, auth FROM subs WHERE pid = ? AND id > ? ORDER BY id LIMIT ' . $batch, [$row['pid'], $row['last']])->fetchAll() : [];
    // Se anota antes de enviar: si el proceso se corta, nadie recibe el mensaje dos veces.
    if (count($subs) < $batch) q('DELETE FROM outbox WHERE id = ?', [$row['id']]);
    else q('UPDATE outbox SET last = ? WHERE id = ?', [$subs[$batch - 1]['id'], $row['id']]);
    if ($subs) {
        $payload = to_json(['title' => $m['title'], 'body' => $m['body'], 'tag' => "{$row['pid']}-{$m['tag']}", 'p' => $row['pid']]);
        $codes = push_send($subs, $payload, ['ttl' => $ttl] + $m);
        $retry = array_filter($subs, fn($s) => $codes[$s['id']] === 0 || $codes[$s['id']] === 429 || $codes[$s['id']] >= 500);
        if ($retry) $codes = push_send($retry, $payload, ['ttl' => $ttl] + $m) + $codes;
        foreach ($codes as $id => $code) {
            // El móvil ha desinstalado la app o retirado el permiso.
            if ($code === 404 || $code === 410) q('DELETE FROM subs WHERE id = ?', [$id]);
            elseif ($code < 200 || $code >= 300) error_log("procesion push: $code");
        }
    }
    return true;
}
