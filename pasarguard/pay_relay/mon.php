<?php
// Picha monitor mailbox, next to the payment relay (index.php is NOT touched by this file).
// The Iran server posts what it sees (scripts/picha_monitor.sh); the bot reads the last report and tells the admins.
//   POST /mon.php   header X-Mon-Key   (the key in /etc/picha-mon.key, known to the Iran server only)   body: {"at":…,"host":"…","problems":[{"key":"…","text":"…"}]}
//   GET  /mon.php   header X-Relay-Key (the bot's pull key from /etc/picha-relay.php)                    → {"received":unix,"report":{…}}
// Nothing here can change an order or a payment: it keeps ONE small JSON file.
declare(strict_types=1);
require getenv('PICHA_RELAY_CONF') ?: '/etc/picha-relay.php';

function out(int $code, array $body): never
{
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($body, JSON_UNESCAPED_UNICODE);
    exit;
}
$file = rtrim(RELAY_DIR, '/') . '/monitor.json';
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method === 'POST') {
    $key = trim((string) @file_get_contents('/etc/picha-mon.key'));
    if ($key === '' || !hash_equals($key, (string) ($_SERVER['HTTP_X_MON_KEY'] ?? ''))) {
        out(403, ['ok' => false]);
    }
    $d = json_decode((string) file_get_contents('php://input', false, null, 0, 20000), true);
    if (!is_array($d) || !isset($d['problems']) || !is_array($d['problems'])) {
        out(400, ['ok' => false, 'error' => 'bad report']);
    }
    file_put_contents($file, json_encode(['received' => time(), 'report' => $d], JSON_UNESCAPED_UNICODE), LOCK_EX);
    out(200, ['ok' => true]);
}
if (!hash_equals(RELAY_KEY, (string) ($_SERVER['HTTP_X_RELAY_KEY'] ?? ''))) {
    out(403, ['ok' => false]);
}
$raw = @file_get_contents($file);
$d = is_string($raw) ? json_decode($raw, true) : null;
out(200, is_array($d) ? $d : ['received' => 0, 'report' => null]);
