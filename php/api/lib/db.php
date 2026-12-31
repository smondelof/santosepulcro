<?php
declare(strict_types=1);

function db_file(): string
{
    return config('db_file') ?: API_DIR . '/datos/procesion.sqlite';
}

function db(): PDO
{
    static $pdo = null;
    if ($pdo) return $pdo;
    try {
        $dir = dirname(db_file());
        if (!is_dir($dir)) @mkdir($dir, 0700, true);
        // Segundo cierre, por si se sube la carpeta sin este archivo.
        if (!is_file("$dir/.htaccess")) @file_put_contents("$dir/.htaccess", "Require all denied\n");
        $db = new PDO('sqlite:' . db_file(), null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_TIMEOUT => 8, // espera si otro proceso está escribiendo
        ]);
        // Sin modo WAL: en un alojamiento con discos de red no es fiable.
        if ((int) $db->query('PRAGMA user_version')->fetchColumn() < 1) install($db);
    } catch (PDOException $e) {
        error_log('procesion bd: ' . $e->getMessage());
        throw new HttpError(503, 'Base de datos no disponible');
    }
    return $pdo = $db;
}

/** Ejecuta una consulta. */
function q(string $sql, array $args = []): PDOStatement
{
    $st = db()->prepare($sql);
    $st->execute($args);
    return $st;
}

/** Varias escrituras seguidas como una sola: más rápido, y se guardan todas o ninguna. */
function transaction(callable $fn): void
{
    db()->exec('BEGIN IMMEDIATE');
    try {
        $fn();
        db()->exec('COMMIT');
    } catch (Throwable $e) {
        db()->exec('ROLLBACK');
        throw $e;
    }
}

function install(PDO $db): void
{
    $db->exec('BEGIN IMMEDIATE');
    $db->exec('
        CREATE TABLE IF NOT EXISTS procs (id TEXT PRIMARY KEY, meta TEXT, route TEXT, route_ver INTEGER NOT NULL DEFAULT 0, notify TEXT, log TEXT);
        CREATE TABLE IF NOT EXISTS positions (pid TEXT NOT NULL, ts INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, acc REAL, speed REAL, heading REAL, battery REAL, along REAL, PRIMARY KEY (pid, ts)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS notices (n INTEGER PRIMARY KEY AUTOINCREMENT, pid TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, level TEXT NOT NULL, created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS notices_pid ON notices (pid);
        CREATE TABLE IF NOT EXISTS photos (pid TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, added INTEGER NOT NULL, lat REAL, lon REAL, PRIMARY KEY (pid, id));
        CREATE TABLE IF NOT EXISTS subs (id INTEGER PRIMARY KEY AUTOINCREMENT, pid TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, UNIQUE (pid, endpoint));
        CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, pid TEXT NOT NULL, msg TEXT NOT NULL, created INTEGER NOT NULL, last INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        PRAGMA user_version = 1;
        COMMIT');
}

function kv_get(string $k): mixed
{
    $v = q('SELECT v FROM kv WHERE k = ?', [$k])->fetchColumn();
    return $v === false ? null : json_decode($v, true);
}

function kv_set(string $k, mixed $v): void
{
    q('REPLACE INTO kv (k, v) VALUES (?, ?)', [$k, to_json($v)]);
}
