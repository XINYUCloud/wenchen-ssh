#!/usr/bin/env bash
# 文谶 SSH 工作台 · 云端保险库服务器端一键部署
#
# 用法（在服务器 root shell 中执行）：
#   curl -sSL https://cdn.jsdelivr.net/gh/XINYUCloud/wenchen-ssh@main/deploy/setup.sh \
#     | bash -s -- '<数据库口令>' '<server_secret>' [站点根目录] [子目录] [数据库名]
#
# 默认把 server/ 部署到 /www/wwwroot/work.fohok.xin/fohok/sshcloud
# 访问地址形如 https://work.fohok.xin/fohok/sshcloud/api/health.php
set -euo pipefail

DB_PASS="${1:?用法: setup.sh <DB_PASS> <SERVER_SECRET> [SITE_ROOT] [SUBDIR] [DB_NAME]}"
SECRET="${2:?缺少 SERVER_SECRET}"
SITE_ROOT="${3:-/www/wwwroot/work.fohok.xin}"
SUBDIR="${4:-fohok/sshcloud}"
DB_NAME="${5:-wenchen_ssh}"
DB_USER="$DB_NAME"
TARGET="$SITE_ROOT/$SUBDIR"
CDN="https://cdn.jsdelivr.net/gh/XINYUCloud/wenchen-ssh@main/server"

FILES="config.php install.sql lib/bootstrap.php lib/crypto.php lib/users.php lib/wenchen.php lib/xgorb.php api/health.php api/auth.php api/vault.php"

echo "==> 目标目录: $TARGET"
mkdir -p "$TARGET/lib" "$TARGET/api"

echo "==> 拉取 server 文件"
for f in $FILES; do
  if curl -fsSL --max-time 30 -o "$TARGET/$f" "$CDN/$f"; then
    echo "    ok  $f"
  else
    echo "    !!  $f 下载失败" >&2
    FAILED=1
  fi
done
if [ "${FAILED:-0}" = "1" ]; then
  echo "==> 回退：从 GitHub 源码包复制"
  TMP="$(mktemp -d)"
  curl -sSL --max-time 120 -o "$TMP/wc.zip" \
    https://codeload.github.com/XINYUCloud/wenchen-ssh/zip/refs/heads/main
  unzip -q -o "$TMP/wc.zip" -d "$TMP/src"
  cp -r "$TMP/src/wenchen-ssh-main/server/." "$TARGET/"
  rm -rf "$TMP"
fi

echo "==> 写入 config.local.php"
cat > "$TARGET/config.local.php" <<PHP
<?php
return [
    'db' => [
        'name' => '$DB_NAME',
        'user' => '$DB_USER',
        'pass' => '$DB_PASS',
    ],
    'server_secret' => '$SECRET',
];
PHP

echo "==> 导入表结构"
sed -e '/CREATE DATABASE/,/;/d' -e '/^USE /d' "$TARGET/install.sql" \
  | mysql -h127.0.0.1 -u"$DB_USER" -p"$DB_PASS" "$DB_NAME"

echo "==> 修正权限"
if id www >/dev/null 2>&1; then
  chown -R www:www "$TARGET"
fi
find "$TARGET" -type d -exec chmod 755 {} +
find "$TARGET" -type f -exec chmod 644 {} +

echo "==> 表清单"
mysql -h127.0.0.1 -u"$DB_USER" -p"$DB_PASS" "$DB_NAME" -e 'show tables'

echo "==> 文件清单"
ls -R "$TARGET"

echo "==> 完成，请访问 /api/health.php 自检"
