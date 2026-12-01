# 文谶 SSH 工作台

基于 Electron 33 的 Windows 桌面 SSH / FTP / 面板运维工作台。账号体系与云端保险库为可选模块，全部功能均可本地离线使用。

## 主要功能

- **SSH 终端**：多标签、分屏、广播输入、会话恢复、快速连接（Ctrl+P）、危险命令拦截、TOFU 主机指纹校验、Tab 补全、片段工具条、会话录制、查找/正则查找
- **文件传输**：SFTP 双栏文件管理（上传/下载/重命名/删除/权限编辑/对比），FTP/FTPS 文件管理（在线编辑、右键菜单、传输队列）
- **AI 助手**：OpenAI 兼容接口，流式输出/思考过程/多模型对比；工具仅在应用内执行（SSH 会话、面板、FTP、云同步），本机命令一律拒绝；支持手动/助手/关闭三档审批
- **面板管理**：1Panel v2、宝塔面板的概览、站点、数据库等查询
- **本地终端**：Ctrl+Alt+T 打开 Windows 本地命令行
- **云端加密保险库**：AES-256-GCM + DPAPI/主密码，云同步密钥永不上传；支持文谶账号与 X-GORB Account
- **在线更新**：GitHub Releases 全量 exe + 增量 zip，自动重启完成补丁

## 仓库结构

| 路径 | 说明 |
| --- | --- |
| `electron/` | 主进程、preload、SSH/FTP/AI/云同步/更新等模块 |
| `renderer/` | 8 个窗口的 HTML/CSS/JS（main / settings / login / mini / panel / ftp / sftp / ai） |
| `server/` | 可选云端保险库 PHP 接口（PDO + AES-256-GCM + HMAC 会话） |
| `deploy/setup.sh` | 云端接口一键部署脚本 |
| `build/icon.ico` | 应用图标 |
| `scripts/` | 辅助构建脚本 |

安装包、截图、本地调试数据、私有配置（`server/config.local.php`）不入库。

## 本地运行 / 构建

```bash
npm install
npm start                 # 开发启动
npm run dist              # 构建 Windows x64 安装包
```

Node 22+ / npm 10+ 推荐。打包产物默认输出到 `release/`（已被 .gitignore 排除）。

## 云端接口（可选）

1. 在 MySQL 中执行 `server/install.sql`。
2. 复制 `server/config.php` 为 `server/config.local.php`，填入数据库口令与 `server_secret`（务必使用随机密钥，勿提交）。
3. 将 `server/` 部署到支持 PHP 8.1+ 的站点，访问 `api/health.php` 自检。
4. 客户端在「设置 → 云端同步 / 账户」中填写接口根地址。

也可在服务器上执行 `deploy/setup.sh <DB_PASS> <SERVER_SECRET> [站点根目录] [子目录] [DB_NAME]` 自动完成部署。

## 安全说明

- 主机密码、私钥、AI API Key 均加密落盘；AI Key 使用 `safeStorage`，不进设置文件、不参与云同步。
- 云端上传的是客户端加密后的密文，服务端仅做二次静态加密；服务端不会接触用户主密码或派生密钥。
- 危险命令执行前强制二次确认并写审计日志；主机密钥变更时默认拒绝连接。
- AI 助手不能操作本机，只能调用应用内已建立的 SSH 会话。

## 许可证

MIT，详见 [LICENSE](LICENSE)。第三方依赖（ssh2、xterm、electron 等）遵循各自许可证。
