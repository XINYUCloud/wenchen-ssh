<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/lib/bootstrap.php';

$method = require_method('GET', 'PUT', 'DELETE');

switch ($method) {
    case 'GET':
        vault_handle_get();
        break;
    case 'PUT':
        vault_handle_put();
        break;
    case 'DELETE':
        vault_handle_delete();
        break;
}

/**
 * GET /api/vault.php
 * 无数据返回 {"ok":true,"payload":null,"version":0}
 */
function vault_handle_get(): void
{
    $user = current_user();
    $userId = (int) $user['id'];

    $stmt = db()->prepare(
        'SELECT payload, iv, tag, key_check, version, updated_at
         FROM cloud_vaults WHERE user_id = ? LIMIT 1'
    );
    $stmt->execute([$userId]);
    $row = $stmt->fetch();

    audit_append((string) $user['sub'], 'vault_get');

    if ($row === false) {
        json_out(['ok' => true, 'payload' => null, 'version' => 0]);
    }

    // 解密服务端静态密文，内部是客户端上传的 payload / iv / tag 的 JSON 包
    $plain = vault_decrypt(
        (string) $row['payload'],
        (string) $row['iv'],
        (string) $row['tag']
    );
    $bundle = json_decode($plain, true);
    if (
        !is_array($bundle)
        || !isset($bundle['payload'], $bundle['iv'], $bundle['tag'])
        || !is_string($bundle['payload'])
        || !is_string($bundle['iv'])
        || !is_string($bundle['tag'])
    ) {
        throw new RuntimeException('vault bundle corrupted');
    }

    json_out([
        'ok'         => true,
        'payload'    => $bundle['payload'],
        'iv'         => $bundle['iv'],
        'tag'        => $bundle['tag'],
        'key_check'  => (string) $row['key_check'],
        'version'    => (int) $row['version'],
        'updated_at' => (string) $row['updated_at'],
    ]);
}

/**
 * PUT /api/vault.php
 * 乐观锁：已存在记录且 base_version 不一致时返回 409，不自增版本。
 */
function vault_handle_put(): void
{
    $user = current_user();
    $userId = (int) $user['id'];

    $body = read_json_body();
    $payload = $body['payload'] ?? null;
    $iv = $body['iv'] ?? null;
    $tag = $body['tag'] ?? null;
    $keyCheck = $body['key_check'] ?? null;
    $baseVersion = $body['base_version'] ?? null;

    if (
        !is_string($payload)
        || !is_string($iv)
        || !is_string($tag)
        || !is_string($keyCheck)
        || !is_int($baseVersion)
        || $baseVersion < 0
    ) {
        json_fail('参数不合法', 400);
    }

    // payload：base64 字符串不超过 8MB，解码后不超过 5MB
    $maxBase64Len = (int) config('max_payload_base64_len', 8 * 1024 * 1024);
    $maxBytes = (int) config('max_payload_bytes', 5 * 1024 * 1024);
    if ($payload === '' || strlen($payload) > $maxBase64Len) {
        json_fail('参数不合法', 400);
    }
    $clientPayload = b64_std_decode($payload);
    if ($clientPayload === null || $clientPayload === '' || strlen($clientPayload) > $maxBytes) {
        json_fail('参数不合法', 400);
    }

    // 客户端 iv / tag 仅做格式与长度校验，原样放进加密包
    $clientIv = b64_std_decode($iv);
    $clientTag = b64_std_decode($tag);
    if ($clientIv === null || $clientTag === null) {
        json_fail('参数不合法', 400);
    }
    if (strlen($clientIv) < 1 || strlen($clientIv) > 64 || strlen($clientTag) < 1 || strlen($clientTag) > 64) {
        json_fail('参数不合法', 400);
    }

    if ($keyCheck === '' || strlen($keyCheck) > 128 || preg_match('/[\x00-\x1F\x7F]/', $keyCheck) === 1) {
        json_fail('参数不合法', 400);
    }

    // 服务端二次静态加密：把客户端三要素打包后整体 AES-256-GCM 加密
    $bundle = json_encode([
        'payload' => $payload,
        'iv'      => $iv,
        'tag'     => $tag,
    ], JSON_UNESCAPED_SLASHES);
    if ($bundle === false) {
        throw new RuntimeException('vault bundle encode failed');
    }
    $sealed = vault_encrypt($bundle);
    $now = date('Y-m-d H:i:s');

    $pdo = db();
    $pdo->beginTransaction();
    try {
        // 行锁保证并发写时版本判断与更新原子化
        $stmt = $pdo->prepare('SELECT version, updated_at FROM cloud_vaults WHERE user_id = ? FOR UPDATE');
        $stmt->execute([$userId]);
        $row = $stmt->fetch();

        if ($row === false) {
            // 首次插入固定 version = 1
            $insert = $pdo->prepare(
                'INSERT INTO cloud_vaults (user_id, payload, iv, tag, key_check, version, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 1, ?, ?)'
            );
            $insert->execute([
                $userId,
                $sealed['payload'],
                $sealed['iv'],
                $sealed['tag'],
                $keyCheck,
                $now,
                $now,
            ]);
            $newVersion = 1;
        } else {
            $currentVersion = (int) $row['version'];
            if ($baseVersion !== $currentVersion) {
                $pdo->rollBack();
                json_out([
                    'ok'         => false,
                    'conflict'   => true,
                    'msg'        => '云端数据已被其他设备更新',
                    'version'    => $currentVersion,
                    'updated_at' => (string) $row['updated_at'],
                ], 409);
            }

            $newVersion = $currentVersion + 1;
            $update = $pdo->prepare(
                'UPDATE cloud_vaults
                 SET payload = ?, iv = ?, tag = ?, key_check = ?, version = ?, updated_at = ?
                 WHERE user_id = ?'
            );
            $update->execute([
                $sealed['payload'],
                $sealed['iv'],
                $sealed['tag'],
                $keyCheck,
                $newVersion,
                $now,
                $userId,
            ]);
        }

        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }

    audit_append((string) $user['sub'], 'vault_put');

    json_out([
        'ok'         => true,
        'version'    => $newVersion,
        'updated_at' => $now,
    ]);
}

/** DELETE /api/vault.php：删除当前用户保险库 */
function vault_handle_delete(): void
{
    $user = current_user();

    $stmt = db()->prepare('DELETE FROM cloud_vaults WHERE user_id = ?');
    $stmt->execute([(int) $user['id']]);

    audit_append((string) $user['sub'], 'vault_delete');

    json_out(['ok' => true]);
}
