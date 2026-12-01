'use strict';

module.exports = {
  APP_NAME: '文谶SSH工作台',
  APP_NAME_EN: 'Wenchen SSH',
  APP_ID: '37ce29108cc8bb23f40408b6035957c2',
  OAUTH_BASE: 'https://account.fohok.xin',
  OAUTH_SCOPE: 'openid profile email',
  OAUTH_CALLBACK_PATH: '/oauth/callback',
  // X-GORB Account：Windows 原生客户端走 PKCE + 自定义协议回调，
  // 不在客户端内嵌 client_secret（仓库公开，密钥会泄露）。
  XGORB_CLIENT_ID: '1f399047e185c7208397475c2cb046df',
  XGORB_AUTH_BASE: 'https://accounts.xgorb.cn/users/oauth',
  XGORB_SCOPE: 'openid profile email',
  XGORB_PROTOCOL: 'wcssh',
  XGORB_REDIRECT_URI: 'wcssh://oauth/callback',
  CLOUD_API_VERSION: 'wenchen-ssh-vault-v1',
  VAULT_FORMAT: 'wenchen-ssh-vault',
  EXPORT_FORMAT: 'wenchen-ssh-export',
  CLOUD_KEY_CHECK_LABEL: 'wenchen-cloud-key-check-v1',
  DEFAULT_HOST_PORT: 22,
};
