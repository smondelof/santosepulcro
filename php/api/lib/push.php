<?php
declare(strict_types=1);
// Notificaciones Web Push (RFC 8030, 8291 y 8292) con OpenSSL y cURL, sin dependencias.

function b64u(string $s): string
{
    return rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
}

function unb64u(string $s): string
{
    return (string) base64_decode(strtr($s, '-_', '+/'), true);
}

/** Solo los servicios push de los navegadores, para que nadie use el servidor contra otras webs. */
function is_push_endpoint(mixed $v): bool
{
    if (!is_string($v) || strlen($v) > 1000 || !filter_var($v, FILTER_VALIDATE_URL)) return false;
    $u = parse_url($v);
    return ($u['scheme'] ?? '') === 'https' && !isset($u['port']) && !isset($u['user'])
        && preg_match('/^(fcm\.googleapis\.com|.+\.(push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com))$/D', $u['host'] ?? '') === 1;
}

function ec_new(): OpenSSLAsymmetricKey
{
    $k = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
    return $k ?: throw new RuntimeException('OpenSSL: ' . openssl_error_string());
}

/** Clave pública sin comprimir (65 bytes). */
function ec_public(OpenSSLAsymmetricKey $k): string
{
    $d = openssl_pkey_get_details($k)['ec'];
    return "\x04" . str_pad($d['x'], 32, "\0", STR_PAD_LEFT) . str_pad($d['y'], 32, "\0", STR_PAD_LEFT);
}

/** Claves del servidor: se crean solas la primera vez. */
function vapid(): array
{
    $k = kv_get('vapid');
    if (!$k) {
        $key = ec_new();
        openssl_pkey_export($key, $pem);
        // Si dos peticiones coinciden, vale la primera.
        q('INSERT OR IGNORE INTO kv (k, v) VALUES (?, ?)', ['vapid', to_json(['publicKey' => b64u(ec_public($key)), 'pem' => $pem])]);
        $k = kv_get('vapid');
    }
    return $k;
}

/** Firma con la que el servidor se identifica ante el servicio push $aud. Vale 12 horas. */
function vapid_jwt(string $pem, string $aud, string $sub): string
{
    $part = fn($o) => b64u(to_json($o));
    $body = $part(['typ' => 'JWT', 'alg' => 'ES256']) . '.' . $part(['aud' => $aud, 'exp' => time() + 12 * 3600, 'sub' => $sub]);
    if (!openssl_sign($body, $der, $pem, OPENSSL_ALGO_SHA256)) throw new RuntimeException('OpenSSL: no se puede firmar');
    // De DER a r|s de 32 bytes cada uno.
    $at = 2;
    $raw = '';
    for ($i = 0; $i < 2; $i++) {
        $len = ord($der[$at + 1]);
        $raw .= str_pad(ltrim(substr($der, $at + 2, $len), "\0"), 32, "\0", STR_PAD_LEFT);
        $at += 2 + $len;
    }
    return $body . '.' . b64u($raw);
}

/** Cifra el mensaje para un móvil concreto (aes128gcm). */
function push_encrypt(array $sub, string $payload): string
{
    $ua = unb64u($sub['p256dh']);
    $der = hex2bin('3059301306072a8648ce3d020106082a8648ce3d030107034200') . $ua;
    $eph = ec_new();
    $as = ec_public($eph);
    $secret = openssl_pkey_derive("-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($der), 64, "\n") . "-----END PUBLIC KEY-----\n", $eph, 32);
    if ($secret === false) throw new RuntimeException('clave del móvil no válida');
    $ikm = hash_hkdf('sha256', $secret, 32, "WebPush: info\0" . $ua . $as, unb64u($sub['auth']));
    $salt = random_bytes(16);
    $cek = hash_hkdf('sha256', $ikm, 16, "Content-Encoding: aes128gcm\0", $salt);
    $nonce = hash_hkdf('sha256', $ikm, 12, "Content-Encoding: nonce\0", $salt);
    $ct = openssl_encrypt($payload . "\x02", 'aes-128-gcm', $cek, OPENSSL_RAW_DATA, $nonce, $tag);
    return $salt . pack('N', 4096) . chr(65) . $as . $ct . $tag;
}

/** Envía un mensaje a varios móviles a la vez. Devuelve id de suscripción => código HTTP (0 = sin respuesta). */
function push_send(array $subs, string $payload, array $opt): array
{
    $keys = vapid();
    $mh = curl_multi_init();
    $hs = [];
    $out = [];
    $jwt = [];
    foreach ($subs as $s) {
        $aud = 'https://' . parse_url($s['endpoint'], PHP_URL_HOST);
        $jwt[$aud] ??= vapid_jwt($keys['pem'], $aud, config('site') ?: 'https://localhost');
        try {
            $body = push_encrypt($s, $payload);
        } catch (Throwable) {
            $out[$s['id']] = 410; // clave imposible: la suscripción no sirve
            continue;
        }
        $h = ['Content-Type: application/octet-stream', 'Content-Encoding: aes128gcm', "Authorization: vapid t={$jwt[$aud]}, k={$keys['publicKey']}", "TTL: {$opt['ttl']}", "Urgency: {$opt['urgency']}"];
        if (!empty($opt['topic'])) $h[] = "Topic: {$opt['topic']}";
        $c = curl_init($s['endpoint']);
        curl_setopt_array($c, [CURLOPT_POST => true, CURLOPT_POSTFIELDS => $body, CURLOPT_HTTPHEADER => $h, CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 8, CURLOPT_CONNECTTIMEOUT => 4]);
        curl_multi_add_handle($mh, $c);
        $hs[$s['id']] = $c;
    }
    do {
        $st = curl_multi_exec($mh, $run);
        if ($run) curl_multi_select($mh, 0.5);
    } while ($run && $st === CURLM_OK);
    foreach ($hs as $id => $c) {
        $out[$id] = (int) curl_getinfo($c, CURLINFO_RESPONSE_CODE);
        curl_multi_remove_handle($mh, $c);
    }
    curl_multi_close($mh);
    return $out;
}
