<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/lib/bootstrap.php';

require_method('POST');

$body = read_json_body();

$accessToken = $body['access_token'] ?? null;
if (!is_string($accessToken)) {
    json_fail('参数不合法', 400);
}
$accessToken = trim($accessToken);
$maxTokenLen = (int) config('max_access_token_len', 200);
if ($accessToken === '' || strlen($accessToken) > $maxTokenLen) {
    json_fail('参数不合法', 400);
}

$provider = isset($body['provider']) && is_scalar($body['provider'])
    ? strtolower(trim((string) $body['provider']))
    : 'wenchen';
if (!in_array($provider, ['wenchen', 'xgorb'], true)) {
    json_fail('参数不合法', 400);
}

// 1. 调对应账号服务的 userinfo 校验 access_token（失败不重试，直接返回可读错误）
$providerLabel = $provider === 'xgorb' ? 'X-GORB 账号' : '文谶账号';
$verify = $provider === 'xgorb'
    ? xgorb_fetch_userinfo($accessToken)
    : wenchen_fetch_userinfo($accessToken);
if (empty($verify['ok']) || !isset($verify['user']) || !is_array($verify['user'])) {
    $msg = isset($verify['msg']) && is_string($verify['msg'])
        ? $verify['msg']
        : $providerLabel . '校验失败：access_token 无效或已过期';
    json_fail($msg, 401);
}

// 2. upsert 用户（保留已有 vault_salt）
$user = user_upsert($verify['user']);

// 3. 查询是否已有云端保险库
$meta = vault_meta((int) $user['id']);

// 4. 签发本服务会话令牌（不落库、不写日志）
$ttl = (int) config('session_ttl', 43200);
if ($ttl <= 0) {
    $ttl = 43200;
}
$sessionToken = session_issue((string) $user['sub'], $ttl);

audit_append((string) $user['sub'], 'auth:' . $provider);

json_out([
    'ok'            => true,
    'provider'      => $provider,
    'session_token' => $sessionToken,
    'expires_in'    => $ttl,
    'user'          => [
        'sub'     => (string) $user['sub'],
        'name'    => (string) ($user['name'] ?? ''),
        'email'   => (string) ($user['email'] ?? ''),
        'picture' => (string) ($user['picture'] ?? ''),
    ],
    'vault_salt'    => (string) $user['vault_salt'],
    'has_vault'     => $meta !== null,
    'vault'         => $meta === null ? null : [
        'version'    => (int) $meta['version'],
        'updated_at' => (string) $meta['updated_at'],
        'key_check'  => (string) $meta['key_check'],
    ],
]);
