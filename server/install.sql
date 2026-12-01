-- ============================================================
-- 文谶 SSH 工作台 · 云端保险库
-- 适用 MySQL 5.7+ / 8.0，字符集 utf8mb4
-- 安全说明：
--   1. 客户端完成端到端加密（AES-256-GCM），服务端只收到密文；
--   2. 服务端再对客户端密文做一次 AES-256-GCM 静态加密后入库；
--   3. 服务端不保存明文、口令、access_token、session_token；
--   4. key_check 为客户端上传的口令校验值，仅用于判断口令是否正确，无法用于解密。
-- ============================================================

SET NAMES utf8mb4;

-- 库名可按部署环境调整，需与 config.php 保持一致
CREATE DATABASE IF NOT EXISTS `wenchen_ssh`
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE `wenchen_ssh`;

-- 用户表：sub 为文谶账号 user.sub，全局唯一
CREATE TABLE IF NOT EXISTS `users` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  `sub` VARCHAR(128) NOT NULL COMMENT '文谶账号 user.sub，用户唯一标识',
  `name` VARCHAR(120) NULL DEFAULT NULL COMMENT '昵称',
  `email` VARCHAR(190) NULL DEFAULT NULL COMMENT '邮箱',
  `picture` VARCHAR(500) NULL DEFAULT NULL COMMENT '头像 URL',
  `vault_salt` VARCHAR(64) NOT NULL COMMENT '客户端派生密钥用的 per-user salt（base64，16 随机字节，约 24 字符）',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  `last_login_at` DATETIME NULL DEFAULT NULL COMMENT '最近登录时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_users_sub` (`sub`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='文谶账号用户';

-- 云端保险库：每个用户最多一份，payload 为服务端静态加密后的 base64 密文
-- 客户端原始 payload / iv / tag 被打包进 JSON 后整体做静态加密，因此服务端 iv/tag 列保存的是静态加密参数
CREATE TABLE IF NOT EXISTS `cloud_vaults` (
  `user_id` BIGINT UNSIGNED NOT NULL COMMENT '用户 ID',
  `payload` MEDIUMTEXT NOT NULL COMMENT '服务端静态加密后的 base64 密文',
  `iv` VARCHAR(64) NOT NULL COMMENT '静态加密 12 字节 IV 的 base64',
  `tag` VARCHAR(64) NOT NULL COMMENT '静态加密 GCM tag 的 base64',
  `key_check` VARCHAR(128) NOT NULL COMMENT '客户端口令校验值（明文，仅用于校验口令是否正确）',
  `version` INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '乐观锁版本号',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (`user_id`),
  CONSTRAINT `fk_cloud_vaults_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='云端保险库（端到端加密数据）';

-- 审计日志：只记录元信息，绝不记录令牌、密文、口令
CREATE TABLE IF NOT EXISTS `audit_log` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  `user_sub` VARCHAR(128) NOT NULL COMMENT '文谶账号 sub',
  `action` VARCHAR(40) NOT NULL COMMENT 'auth / vault_get / vault_put / vault_delete',
  `ip` VARCHAR(45) NOT NULL DEFAULT '' COMMENT '请求来源 IP',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '发生时间',
  PRIMARY KEY (`id`),
  KEY `idx_audit_user_time` (`user_sub`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='审计日志（仅元信息）';
