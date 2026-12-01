<?php
declare(strict_types=1);

/**
 * 统一引导：配置、PDO、JSON 输出、CORS、请求方法校验、Bearer 解析、错误处理。
 * 安全要点：
 *   - display_errors 关闭，异常只返回通用错误，绝不泄露堆栈；
 *   - 不记录 access_token / session_token / payload / 口令；
 *   - 全部 SQL 走 PDO 预处理，关闭模拟预处理。
 */

ini_set('display_errors', '0');
ini_set('log_errors', '1');
error_reporting(E_ALL);

require_once __DIR__ . '/crypto.php';
require_once __DIR__ . '/users.php';
require_once __DIR__ . '/wenchen.php';
require_once __DIR__ . '/xgorb.php';

$GLOBALS['__wenchen_json_sent'] = false;

/** 读取配置（config.php 每次请求只加载一次） */
function config(string $key = '', $default = null)
{
    static $config = null;
    if ($config === null) {
        $loaded = require dirname(__DIR__) . '/config.php';
        $config = is_array($loaded) ? $loaded : [];
    }
    if ($key === '') {
        return $config;
    }
    return array_key_exists($key, $config) ? $config[$key] : $default;
}

/** 输出 JSON 并结束请求 */
function json_out($data, int $status = 200): void
{
    if (!headers_sent()) {
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: no-store');
        http_response_code($status);
    }
    $GLOBALS['__wenchen_json_sent'] = true;
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

/** 统一的失败响应 */
function json_fail(string $msg, int $status = 400, array $extra = []): void
{
    json_out(array_merge(['ok' => false, 'msg' => $msg], $extra), $status);
}

/** 校验 HTTP 方法，不匹配返回 405 */
function require_method(string ...$allowed): string
{
    $method = strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? ''));
    $allowed = array_map('strtoupper', $allowed);
    if (!in_array($method, $allowed, true)) {
        if (!headers_sent()) {
            header('Allow: ' . implode(', ', $allowed));
        }
        json_fail('请求方法不允许', 405);
    }
    return $method;
}

/** 读取并解析 JSON 请求体，非法时直接返回 400 */
function read_json_body(): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || $raw === '') {
        json_fail('参数不合法', 400);
    }
    // 8MB payload 的 base64 JSON 请求体不会超过 9MB
    if (strlen($raw) > 9 * 1024 * 1024) {
        json_fail('参数不合法', 400);
    }
    $data = json_decode($raw, true);
    if (!is_array($data)) {
        json_fail('参数不合法', 400);
    }
    return $data;
}

/** 解析 Authorization: Bearer <token>，缺失或格式错误返回 401 */
function bearer_token(): string
{
    $header = '';
    if (!empty($_SERVER['HTTP_AUTHORIZATION'])) {
        $header = (string) $_SERVER['HTTP_AUTHORIZATION'];
    } elseif (!empty($_SERVER['REDIRECT_HTTP_AUTHORIZATION'])) {
        $header = (string) $_SERVER['REDIRECT_HTTP_AUTHORIZATION'];
    } elseif (function_exists('getallheaders')) {
        foreach (getallheaders() as $name => $value) {
            if (strcasecmp((string) $name, 'Authorization') === 0) {
                $header = (string) $value;
                break;
            }
        }
    }

    if (!preg_match('/^\s*Bearer\s+([^\s]+)\s*$/i', $header, $matches)) {
        json_fail('会话无效或已过期', 401);
    }

    $token = $matches[1];
    // 令牌长度防御，避免异常超长输入
    if (strlen($token) > 2048) {
        json_fail('会话无效或已过期', 401);
    }
    return $token;
}

/** 校验会话并返回用户记录（对应 users 表一行） */
function current_user(): array
{
    $payload = session_verify(bearer_token());
    if ($payload === null) {
        json_fail('会话无效或已过期', 401);
    }

    $user = user_find_by_sub((string) $payload['sub']);
    if ($user === null) {
        json_fail('会话无效或已过期', 401);
    }
    return $user;
}

/** PDO 单例 */
function db(): PDO
{
    static $pdo = null;
    if ($pdo instanceof PDO) {
        return $pdo;
    }

    $cfg = config('db');
    $dsn = sprintf(
        'mysql:host=%s;port=%d;dbname=%s;charset=%s',
        (string) $cfg['host'],
        (int) $cfg['port'],
        (string) $cfg['name'],
        (string) $cfg['charset']
    );

    $pdo = new PDO($dsn, (string) $cfg['user'], (string) $cfg['pass'], [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES   => false,
        PDO::ATTR_STRINGIFY_FETCHES  => false,
        PDO::ATTR_TIMEOUT            => 5,
    ]);

    return $pdo;
}

/** 取请求来源 IP（只信任 REMOTE_ADDR，避免伪造） */
function client_ip(): string
{
    $ip = (string) ($_SERVER['REMOTE_ADDR'] ?? '');
    if (filter_var($ip, FILTER_VALIDATE_IP) === false) {
        return '';
    }
    return substr($ip, 0, 45);
}

// ---------------------------------------------------------------
// 错误处理：异常 / 致命错误统一返回通用 JSON
// ---------------------------------------------------------------
set_exception_handler(static function (Throwable $e): void {
    // 只记录异常类型与消息，不记录请求体（可能含令牌/密文）
    error_log('[wenchen-ssh-cloud] ' . get_class($e) . ': ' . $e->getMessage());
    json_fail('服务器内部错误', 500);
});

register_shutdown_function(static function (): void {
    $error = error_get_last();
    if ($error === null) {
        return;
    }
    $fatalTypes = [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR, E_USER_ERROR];
    if (!in_array($error['type'], $fatalTypes, true)) {
        return;
    }
    if (!empty($GLOBALS['__wenchen_json_sent'])) {
        return;
    }
    error_log('[wenchen-ssh-cloud] fatal: ' . $error['message'] . ' in ' . $error['file'] . ':' . $error['line']);
    if (!headers_sent()) {
        header('Content-Type: application/json; charset=utf-8');
        http_response_code(500);
    }
    echo json_encode(['ok' => false, 'msg' => '服务器内部错误'], JSON_UNESCAPED_UNICODE);
});

// ---------------------------------------------------------------
// CORS：允许任意来源（Electron file:// 的 Origin 为 null），不使用 Cookie
// ---------------------------------------------------------------
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS');
header('Access-Control-Allow-Headers: Authorization, Content-Type, Accept');
header('Access-Control-Max-Age: 86400');
header('X-Content-Type-Options: nosniff');

// 预检请求直接 204
if (strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? '')) === 'OPTIONS') {
    http_response_code(204);
    exit;
}
