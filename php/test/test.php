<?php
// Pruebas del servidor PHP: php php/test/test.php
declare(strict_types=1);
require __DIR__ . '/../api/lib/boot.php';
ini_set('display_errors', '1');

$fails = 0;
function check(string $name, bool $ok): void
{
    global $fails;
    if (!$ok) $fails++;
    echo $ok ? '  ok  ' : 'FALLO ', $name, "\n";
}
function bad(callable $f): bool
{
    try { $f(); } catch (BadRequest) { return true; }
    return false;
}

// Recorrido recto de ~1112 m hacia el norte, en una hora.
$A = ['lat' => 42.0, 'lon' => -4.53];
$B = ['lat' => 42.01, 'lon' => -4.53];
$T = iso_ms('2027-03-26T20:00:00+01:00');
$iso = fn(int $min) => gmdate('Y-m-d\TH:i:s\Z', intdiv($T, 1000) + $min * 60);
$route = ['path' => [$A, $B], 'waypoints' => [
    ['id' => 's', 'name' => 'Salida', 'scheduled' => $iso(0)] + $A,
    ['id' => 'm', 'name' => 'Mitad', 'lat' => 42.005, 'lon' => -4.53, 'scheduled' => $iso(30), 'poi' => true],
    ['id' => 'l', 'name' => 'Llegada', 'scheduled' => $iso(60)] + $B,
]];

check('fechas: ISO con zona y rechazo de textos', $T === 1806087600000 && iso_ms('mañana') === null);
check('distancia', abs(distance($A, $B) - 1112) < 1);
$loop = [$A, $B, $A];
$cum = cumulative($loop);
check('ida y vuelta: el último avance evita saltos', project(['lat' => 42.002, 'lon' => -4.53], $loop, $cum)['along'] < 300 && project(['lat' => 42.002, 'lon' => -4.53], $loop, $cum, 1900)['along'] > 1800);
$o = project_in_order([$A, $B, $A], $loop, $cum);
check('la llegada queda al final', $o[0] == 0 && round($o[2]) == round($cum[2]));
$now = $T + 20 * MIN;
$pr = compute_progress($route, ['lat' => 42.0025, 'lon' => -4.53, 'ts' => $now], [], $now);
check('retraso y hora estimada', abs($pr['delayMs'] - 5 * MIN) < MIN && abs($pr['waypoints'][1]['eta'] - $T - 35 * MIN) < MIN && $pr['waypoints'][0]['passed']);

$st = ['meta' => ['name' => 'A', 'status' => 'live'], 'position' => ['lat' => 42], 'progress' => $pr, 'stale' => false];
[$m, $log] = due_messages($st, ['points' => 'poi', 'pointsLeadMin' => 20] + DEFAULT_NOTIFY, ['lastEvery' => 0] + EMPTY_LOG, $now);
check('avisos de punto y de estado', count($m) === 2 && $m[0]['body'] === 'Se acerca a Mitad hacia las 20:35.' && str_ends_with($m[1]['body'], 'Lleva 5 min de retraso.'));
check('no se repiten', due_messages($st, ['points' => 'poi', 'pointsLeadMin' => 20] + DEFAULT_NOTIFY, $log, $now)[0] === []);
$st = ['meta' => ['name' => 'A', 'status' => 'scheduled', 'startsAt' => $iso(0)], 'position' => null, 'progress' => null, 'stale' => true];
check('aviso de salida', due_messages($st, DEFAULT_NOTIFY, EMPTY_LOG, $T - 58 * MIN)[0][0]['body'] === 'Sale a las 20:00 (faltan 58 min).');

check('solo servicios push conocidos', is_push_endpoint('https://web.push.apple.com/x') && !is_push_endpoint('https://fcm.googleapis.com.malo.es/x') && !is_push_endpoint('http://fcm.googleapis.com/x'));
$k = ec_new();
openssl_pkey_export($k, $pem);
[$h, $p, $s] = explode('.', vapid_jwt($pem, 'https://web.push.apple.com', 'https://x.es'));
$int = fn(string $n) => "\x02" . chr(strlen($n = (ord(($n = ltrim($n, "\0"))[0]) > 127 ? "\0" : '') . $n)) . $n;
$der = $int(substr(unb64u($s), 0, 32)) . $int(substr(unb64u($s), 32));
check('firma VAPID', strlen(unb64u($s)) === 64 && openssl_verify("$h.$p", "\x30" . chr(strlen($der)) . $der, openssl_pkey_get_details($k)['key'], OPENSSL_ALGO_SHA256) === 1);

// Descifra como lo haría el móvil.
$ua = ec_new();
$auth = random_bytes(16);
$c = push_encrypt(['p256dh' => b64u(ec_public($ua)), 'auth' => b64u($auth)], 'hola ✚');
[$salt, $as, $ct] = [substr($c, 0, 16), substr($c, 21, 65), substr($c, 86)];
$pub = "-----BEGIN PUBLIC KEY-----\n" . base64_encode(hex2bin('3059301306072a8648ce3d020106082a8648ce3d030107034200') . $as) . "\n-----END PUBLIC KEY-----\n";
$ikm = hash_hkdf('sha256', openssl_pkey_derive($pub, $ua, 32), 32, "WebPush: info\0" . ec_public($ua) . $as, $auth);
$plain = openssl_decrypt(substr($ct, 0, -16), 'aes-128-gcm', hash_hkdf('sha256', $ikm, 16, "Content-Encoding: aes128gcm\0", $salt), OPENSSL_RAW_DATA, hash_hkdf('sha256', $ikm, 12, "Content-Encoding: nonce\0", $salt), substr($ct, -16));
check('cifrado de notificaciones', $plain === "hola ✚\x02");

check('validación', bad(fn() => v_route(['path' => [$A]])) && bad(fn() => v_photo(['id' => '../../../x', 'ts' => $T])) && bad(fn() => v_positions([])) && bad(fn() => v_positions('x')) && bad(fn() => v_notice(null)) && bad(fn() => v_sub('x')));
exit($fails ? 1 : 0);
