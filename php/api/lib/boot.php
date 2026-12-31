<?php
declare(strict_types=1);

date_default_timezone_set('UTC');
ini_set('display_errors', '0');

const API_DIR = __DIR__ . '/..';
const LIVE_DIR = API_DIR . '/live'; // archivos públicos generados: estado en JSON y fotos

class HttpError extends Exception
{
    public function __construct(public int $status, string $msg)
    {
        parent::__construct($msg);
    }
}

class BadRequest extends HttpError
{
    public function __construct(string $msg)
    {
        parent::__construct(400, $msg);
    }
}

function config(string $key): string
{
    static $c = null;
    if ($c === null) {
        $f = API_DIR . '/config.php';
        if (!is_file($f)) throw new HttpError(503, 'Falta config.php');
        $c = require $f;
    }
    return (string) ($c[$key] ?? '');
}

/** Hora actual en milisegundos. */
function now_ms(): int
{
    return (int) floor(microtime(true) * 1000);
}

/** Fecha ISO 8601 a milisegundos, o null si no es válida. */
function iso_ms(mixed $v): ?int
{
    if (!is_string($v) || !preg_match('/^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/', $v)) return null;
    try {
        return (int) (new DateTimeImmutable($v))->format('Uv');
    } catch (Exception) {
        return null;
    }
}

function to_json(mixed $v): string
{
    return json_encode($v, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
}

/** Escribe sin que nadie llegue a leer un archivo a medias. */
function write_file(string $path, string $data): void
{
    $dir = dirname($path);
    if (!is_dir($dir) && !@mkdir($dir, 0755, true) && !is_dir($dir)) throw new RuntimeException("no se puede crear $dir");
    $tmp = $path . '.' . bin2hex(random_bytes(4)) . '.tmp';
    if (file_put_contents($tmp, $data) !== strlen($data) || !rename($tmp, $path)) {
        @unlink($tmp);
        throw new RuntimeException("no se puede escribir $path");
    }
}

foreach (['db', 'geo', 'validate', 'push', 'notify', 'store'] as $f) require_once __DIR__ . "/$f.php";
