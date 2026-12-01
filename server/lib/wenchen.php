<?php
declare(strict_types=1);

/**
 * 文谶账号 OAuth 校验（公开客户端，无 app_secret）。
 * 仅调用 userinfo.php 校验 access_token，失败不重试，避免触发账号服务限流。
 */
function wenchen_fetch_userinfo(string $accessToken): array
{
    $cfg = config('wenchen');
    if (!is_array($cfg)) {
        return ['ok' => false, 'status' => 0, 'msg' => '文谶账号校验失败：服务端配置缺失'];
    }
    if (!function_exists('curl_init')) {
        return ['ok' => false, 'status' => 0, 'msg' => '文谶账号校验失败：服务端缺少 curl 扩展'];
    }

    $url = (string) ($cfg['userinfo_url'] ?? '');
    $appId = (string) ($cfg['app_id'] ?? '');
    $timeout = (int) ($cfg['timeout'] ?? 10);
    if ($timeout <= 0) {
        $timeout = 10;
    }
    if ($url === '' || $appId === '') {
        return ['ok' => false, 'status' => 0, 'msg' => '文谶账号校验失败：服务端配置缺失'];
    }

    $ch = curl_init($url);
    if ($ch === false) {
        return ['ok' => false, 'status' => 0, 'msg' => '文谶账号校验失败：无法连接账号服务，请稍后重试'];
    }

    curl_setopt_array($ch, [
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => http_build_query([
            'app_id'       => $appId,
            'access_token' => $accessToken,
        ], '', '&'),
        CURLOPT_HTTPHEADER     => [
            'Content-Type: application/x-www-form-urlencoded',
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
        return ['ok' => false, 'status' => 0, 'msg' => '文谶账号校验失败：无法连接账号服务，请稍后重试'];
    }
    if ($status === 429 || $status === 520) {
        return ['ok' => false, 'status' => $status, 'msg' => '文谶账号校验失败：账号服务繁忙（触发限流），请稍后重试'];
    }
    if ($status !== 200) {
        return ['ok' => false, 'status' => $status, 'msg' => '文谶账号校验失败：access_token 无效或已过期'];
    }

    $data = json_decode((string) $body, true);
    if (!is_array($data) || empty($data['ok']) || !isset($data['user']) || !is_array($data['user'])) {
        return ['ok' => false, 'status' => $status, 'msg' => '文谶账号校验失败：access_token 无效或已过期'];
    }

    $rawUser = $data['user'];
    $sub = isset($rawUser['sub']) && is_scalar($rawUser['sub']) ? trim((string) $rawUser['sub']) : '';
    if ($sub === '' || strlen($sub) > 128) {
        return ['ok' => false, 'status' => $status, 'msg' => '文谶账号校验失败：响应缺少有效的 sub'];
    }

    return [
        'ok'   => true,
        'user' => [
            'sub'     => $sub,
            'name'    => isset($rawUser['name']) && is_scalar($rawUser['name']) ? (string) $rawUser['name'] : '',
            'email'   => isset($rawUser['email']) && is_scalar($rawUser['email']) ? (string) $rawUser['email'] : '',
            'picture' => isset($rawUser['picture']) && is_scalar($rawUser['picture']) ? (string) $rawUser['picture'] : '',
        ],
    ];
}
