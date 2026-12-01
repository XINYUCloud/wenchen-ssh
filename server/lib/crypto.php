<?php
declare(strict_types=1);

/**
 * 加密工具：
 *   - base64 / base64url 编解码（严格校验）
 *   - AES-256-GCM 静态加密（固定 AAD）
 *   - HMAC-SHA256 会话令牌签发 / 校验
 * 安全要点：静态加密密钥来自 config('server_secret')，不落库、不输出。
 */

/** base64url 编码（无填充） */
function b64url_encode(string $raw): string
{
    return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
}

/** base64url 解码，非法输入返回 null */
function b64url_decode(string $value): ?string
{
    if ($value === '' || preg_match('/^[A-Za-z0-9\-_]+$/', $value) !== 1) {
        return null;
    }
    $remainder = strlen($value) % 4;
    if ($remainder === 1) {
        return null;
    }
    $b64 = strtr($value, '-_', '+/');
    if ($remainder > 0) {
        $b64 .= str_repeat('=', 4 - $remainder);
    }
    $decoded = base64_decode($b64, true);
    return $decoded === false ? null : $decoded;
}

/**
 * 严格的标准 base64 解码（兼容无填充输入），非法返回 null。
 * 用于客户端上传的 payload / iv / tag 以及库中的静态密文。
 */
function b64_std_decode(string $value): ?string
{
    if ($value === '' || preg_match('#^[A-Za-z0-9+/]+={0,2}$#', $value) !== 1) {
        return null;
    }
    if (strpos($value, '=') !== false && strlen($value) % 4 !== 0) {
        return null;
    }
    $remainder = strlen($value) % 4;
    if ($remainder === 1) {
        return null;
    }
    if ($remainder > 0) {
        $value .= str_repeat('=', 4 - $remainder);
    }
    $decoded = base64_decode($value, true);
    return $decoded === false ? null : $decoded;
}

/** 由 server_secret 派生 32 字节 AES-256 密钥 */
function static_key(): string
{
    $secret = (string) config('server_secret', '');
    if ($secret === '') {
        throw new RuntimeException('server secret is not configured');
    }
    $decoded = base64_decode($secret, true);
    if ($decoded !== false && strlen($decoded) === 32) {
        return $decoded;
    }
    return hash('sha256', $secret, true);
}

/** 会话令牌签名密钥（直接用 server_secret 字符串做 HMAC） */
function session_signing_key(): string
{
    $secret = (string) config('server_secret', '');
    if ($secret === '') {
        throw new RuntimeException('server secret is not configured');
    }
    return $secret;
}

/**
 * AES-256-GCM 静态加密。
 * @return array{payload:string, iv:string, tag:string} 均为标准 base64
 */
function vault_encrypt(string $plaintext): array
{
    $key = static_key();
    $iv = random_bytes(12);
    $tag = '';
    $cipher = openssl_encrypt(
        $plaintext,
        'aes-256-gcm',
        $key,
        OPENSSL_RAW_DATA,
        $iv,
        $tag,
        (string) config('vault_aad', 'wenchen-ssh-vault-v1'),
        16
    );
    if ($cipher === false || strlen($tag) !== 16) {
        throw new RuntimeException('vault encryption failed');
    }
    return [
        'payload' => base64_encode($cipher),
        'iv'      => base64_encode($iv),
        'tag'     => base64_encode($tag),
    ];
}

/** AES-256-GCM 静态解密，参数不一致或校验失败时抛异常 */
function vault_decrypt(string $payloadB64, string $ivB64, string $tagB64): string
{
    $cipher = b64_std_decode($payloadB64);
    $iv = b64_std_decode($ivB64);
    $tag = b64_std_decode($tagB64);
    if ($cipher === null || $iv === null || $tag === null) {
        throw new RuntimeException('vault ciphertext malformed');
    }
    if (strlen($iv) !== 12 || strlen($tag) !== 16) {
        throw new RuntimeException('vault ciphertext malformed');
    }

    $plaintext = openssl_decrypt(
        $cipher,
        'aes-256-gcm',
        static_key(),
        OPENSSL_RAW_DATA,
        $iv,
        $tag,
        (string) config('vault_aad', 'wenchen-ssh-vault-v1')
    );
    if ($plaintext === false) {
        throw new RuntimeException('vault decryption failed');
    }
    return $plaintext;
}

/**
 * 签发会话令牌：base64url(payload) . hex(hmac-sha256)
 * payload = {"sub":..., "iat":..., "exp":...}
 * 令牌不落库、不写日志。
 */
function session_issue(string $sub, int $ttl): string
{
    $now = time();
    if ($ttl <= 0) {
        $ttl = 43200;
    }
    $payload = [
        'sub' => $sub,
        'iat' => $now,
        'exp' => $now + $ttl,
    ];
    $json = json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    if ($json === false) {
        throw new RuntimeException('session payload encode failed');
    }
    $payloadB64 = b64url_encode($json);
    $signature = hash_hmac('sha256', $payloadB64, session_signing_key());
    return $payloadB64 . '.' . $signature;
}

/**
 * 校验会话令牌，成功返回 payload 数组，失败返回 null。
 * 使用 hash_equals 防时序攻击，并检查 exp。
 */
function session_verify(string $token): ?array
{
    $parts = explode('.', $token);
    if (count($parts) !== 2) {
        return null;
    }
    [$payloadB64, $signature] = $parts;
    if ($payloadB64 === '' || $signature === '') {
        return null;
    }

    $expected = hash_hmac('sha256', $payloadB64, session_signing_key());
    if (!hash_equals($expected, $signature)) {
        return null;
    }

    $json = b64url_decode($payloadB64);
    if ($json === null) {
        return null;
    }
    $payload = json_decode($json, true);
    if (!is_array($payload)) {
        return null;
    }
    if (!isset($payload['sub'], $payload['exp']) || !is_string($payload['sub']) || $payload['sub'] === '') {
        return null;
    }
    if (!is_int($payload['exp']) || $payload['exp'] <= time()) {
        return null;
    }

    return $payload;
}
