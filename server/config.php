<?php
declare(strict_types=1);

/**
 * 文谶 SSH 工作台 · 云端保险库配置
 *
 * 安全提示：
 *   - server_secret 用于「AES-256-GCM 静态加密」和「会话令牌 HMAC 签名」。
 *   - 生产环境必须通过环境变量 WENCHEN_CLOUD_SECRET 提供，不要提交真实密钥。
 *   - 支持两种形式：32 字节原始数据的 base64；或任意长随机字符串（内部用 sha256 派生）。
 *   - 下面的默认值只是占位符，部署前必须替换。
 */

$config = [
    'db' => [
        'host'    => getenv('WENCHEN_DB_HOST') ?: '127.0.0.1',
        'port'    => (int) (getenv('WENCHEN_DB_PORT') ?: 3306),
        'name'    => getenv('WENCHEN_DB_NAME') ?: 'wenchen_ssh',
        'user'    => getenv('WENCHEN_DB_USER') ?: 'wenchen_ssh',
        'pass'    => getenv('WENCHEN_DB_PASS') ?: '',
        'charset' => 'utf8mb4',
    ],

    // 必须替换：建议使用 `openssl rand -base64 32` 生成
    'server_secret' => getenv('WENCHEN_CLOUD_SECRET') ?: 'CHANGE_ME_wenchen_ssh_cloud_secret_placeholder_replace_before_production',

    'wenchen' => [
        'userinfo_url' => 'https://account.fohok.xin/oauth/userinfo.php',
        'app_id'       => '37ce29108cc8bb23f40408b6035957c2',
        'timeout'      => 10,
    ],

    'xgorb' => [
        'userinfo_url' => 'https://accounts.xgorb.cn/users/oauth/userinfo.php',
        'timeout'      => 10,
    ],

    // 会话令牌有效期（秒），默认 12 小时
    'session_ttl'    => 43200,

    // 静态加密的固定 AAD，前后必须一致
    'vault_aad'      => 'wenchen-ssh-vault-v1',

    // 客户端 payload 解码后的上限 5MB
    'max_payload_bytes' => 5 * 1024 * 1024,
    // 客户端 payload base64 字符串上限 8MB
    'max_payload_base64_len' => 8 * 1024 * 1024,
    // access_token 最大长度（X-GORB 令牌通常较长）
    'max_access_token_len' => 4096,
];

// 本地私密覆盖（不入库）：config.local.php 只需返回需要覆盖的键
$local = __DIR__ . '/config.local.php';
if (is_file($local)) {
    $override = require $local;
    if (is_array($override)) {
        $config = array_replace_recursive($config, $override);
    }
}

return $config;
