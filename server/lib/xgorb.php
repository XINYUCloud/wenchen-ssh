<?php
declare(strict_types=1);

/**
 * X-GORB Account 校验（OAuth 2.0 公开客户端）。
 * 使用 Bearer access_token 调用 userinfo，失败不重试，避免触发账号服务限流。
 * sub 统一加前缀 xgorb:，避免与文谶账号的 sub 冲突。
 */
function xgorb_fetch_userinfo(string $accessToken): array
{
    $cfg = config('xgorb');
    if (!is_array($cfg)) {
        return ['ok' => false, 'status' => 0, 'msg' => 'X-GORB 账号校验失败：服务端配置缺失'];
    }
    if (!function_exists('curl_init')) {
        return ['ok' => false, 'status' => 0, 'msg' => 'X-GORB 账号校验失败：服务端缺少 curl 扩展'];
    }

    $url = (string) ($cfg['userinfo_url'] ?? '');
    $timeout = (int) ($cfg['timeout'] ?? 10);
    if ($timeout <= 0) {
        $timeout = 10;
    }
    if ($url === '') {
        return ['ok' => false, 'status' => 0, 'msg' => 'X-GORB 账号校验失败：服务端配置缺失'];
    }

    $ch = curl_init($url);
    if ($ch === false) {
        return ['ok' => false, 'status' => 0, 'msg' => 'X-GORB 账号校验失败：无法连接账号服务，请稍后重试'];
    }

    curl_setopt_array($ch, [
        CURLOPT_HTTPGET        => true,
        CURLOPT_HTTPHEADER     => [
            'Authorization: Bearer ' . $accessToken,
            'Accept: application/json',
            'Expect:',
        ],
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT        => $timeout,
        CURLOPT_CONNECTTIMEOUT => min(5, $timeout),
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_SSL_VERIFYHOST => 2,
        CURLOPT_USERAGENT      => 'wenchen-ssh-cloud/1.0',
    ]);

    $body = curl_exec($ch);
    $errno = curl_errno($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);

    if ($errno !== 0 || $body === false) {
        return ['ok' => false, 'status' => 0, 'msg' => 'X-GORB 账号校验失败：无法连接账号服务，请稍后重试'];
    }
    if ($status === 429 || $status === 520) {
        return ['ok' => false, 'status' => $status, 'msg' => 'X-GORB 账号校验失败：账号服务繁忙（触发限流），请稍后重试'];
    }
    if ($status !== 200) {
        return ['ok' => false, 'status' => $status, 'msg' => 'X-GORB 账号校验失败：access_token 无效或已过期'];
    }

    $data = json_decode((string) $body, true);
    if (!is_array($data)) {
        return ['ok' => false, 'status' => $status, 'msg' => 'X-GORB 账号校验失败：响应格式异常'];
    }

    $sub = isset($data['sub']) && is_scalar($data['sub']) ? trim((string) $data['sub']) : '';
    if ($sub === '' || strlen($sub) > 120) {
        return ['ok' => false, 'status' => $status, 'msg' => 'X-GORB 账号校验失败：响应缺少有效的 sub'];
    }
    $name = '';
    foreach (['name', 'nickname', 'preferred_username'] as $key) {
        if (isset($data[$key]) && is_scalar($data[$key]) && trim((string) $data[$key]) !== '') {
            $name = trim((string) $data[$key]);
            break;
        }
    }

    return [
        'ok'   => true,
        'user' => [
            'sub'     => 'xgorb:' . $sub,
            'name'    => $name,
            'email'   => isset($data['email']) && is_scalar($data['email']) ? (string) $data['email'] : '',
            'picture' => isset($data['picture']) && is_scalar($data['picture']) ? (string) $data['picture'] : '',
        ],
    ];
}
