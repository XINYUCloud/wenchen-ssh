<?php
declare(strict_types=1);

/**
 * 用户与保险库元数据访问。
 * 所有 SQL 均为 PDO 预处理；审计日志只记录 action / ip / sub，不记录任何密文或令牌。
 */

/**
 * UTF-8 安全截断，避免 VARCHAR 超长导致写入失败。
 * 仅依赖 PCRE（PHP 核心），按字符而非字节截断。
 */
function utf8_cut(string $value, int $maxChars): string
{
    if ($value === '' || $maxChars <= 0) {
        return '';
    }
    if (preg_match('/^.{0,' . $maxChars . '}/us', $value, $matches) !== 1) {
        // 非法 UTF-8 不写入数据库，避免 MySQL 报错
        return '';
    }
    return $matches[0];
}

/** 按文谶 sub 查询用户 */
function user_find_by_sub(string $sub): ?array
{
    $stmt = db()->prepare(
        'SELECT id, sub, name, email, picture, vault_salt, created_at, updated_at, last_login_at
         FROM users WHERE sub = ? LIMIT 1'
    );
    $stmt->execute([$sub]);
    $row = $stmt->fetch();
    return $row === false ? null : $row;
}

/**
 * 按 sub upsert 用户。
 * 首次登录生成 16 字节随机 salt（base64 后 24 字符），后续登录不覆盖已有 salt，
 * 保证客户端派生的密钥始终一致。
 */
function user_upsert(array $wenchenUser): array
{
    $sub = trim((string) ($wenchenUser['sub'] ?? ''));
    if ($sub === '' || strlen($sub) > 128) {
        throw new RuntimeException('invalid user sub');
    }

    $name = utf8_cut((string) ($wenchenUser['name'] ?? ''), 120);
    $email = utf8_cut((string) ($wenchenUser['email'] ?? ''), 190);
    $picture = utf8_cut((string) ($wenchenUser['picture'] ?? ''), 500);

    // 首次插入使用随机 salt；已存在时保留原 salt
    $salt = base64_encode(random_bytes(16));

    $stmt = db()->prepare(
        'INSERT INTO users (sub, name, email, picture, vault_salt, created_at, updated_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, NOW(), NOW(), NOW())
         ON DUPLICATE KEY UPDATE
             name = COALESCE(NULLIF(VALUES(name), \'\'), name),
             email = COALESCE(NULLIF(VALUES(email), \'\'), email),
             picture = COALESCE(NULLIF(VALUES(picture), \'\'), picture),
             updated_at = NOW(),
             last_login_at = NOW()'
    );
    $stmt->execute([$sub, $name, $email, $picture, $salt]);

    $user = user_find_by_sub($sub);
    if ($user === null) {
        throw new RuntimeException('user upsert failed');
    }
    return $user;
}

/** 查询保险库元信息（不读取密文），无数据返回 null */
function vault_meta(int $userId): ?array
{
    $stmt = db()->prepare(
        'SELECT version, updated_at, key_check FROM cloud_vaults WHERE user_id = ? LIMIT 1'
    );
    $stmt->execute([$userId]);
    $row = $stmt->fetch();
    return $row === false ? null : $row;
}

/** 写审计日志；失败不影响主流程，且绝不记录敏感内容 */
function audit_append(string $userSub, string $action): void
{
    try {
        $stmt = db()->prepare(
            'INSERT INTO audit_log (user_sub, action, ip, created_at) VALUES (?, ?, ?, NOW())'
        );
        $stmt->execute([$userSub, $action, client_ip()]);
    } catch (Throwable $e) {
        error_log('[wenchen-ssh-cloud] audit insert failed: ' . get_class($e));
    }
}
