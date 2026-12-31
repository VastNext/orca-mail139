# 139 Mail (Unofficial) for Orca

> **非官方声明**：本插件是社区开发的第三方工具，与中国移动及其 139 邮箱产品**无任何隶属、合作或官方认可关系**。"139 Mail" 是中国移动的商标，此处仅作描述性使用。插件通过 139 邮箱官方提供的 IMAP/SMTP 协议与用户自己的邮箱账号交互。

让 Orca 像连接 Gmail 一样连接 139 邮箱的插件。

## 对应关系：Orca 的 Gmail 集成 vs 本插件

| Orca Google 集成 | 本插件 |
| --- | --- |
| `orca google client import` + `connect`（OAuth 令牌存本机） | 插件设置填邮箱地址 + 面板保存授权码（Orca 加密 Secrets 存本机） |
| Orca runtime 持令牌，提供 `google.gmail.*` 网关 | 打包的 `mail139.cjs` 持凭据，提供 MCP 工具网关 |
| `orca google bot --on`（agent 授权） | `contributes.mcpServers`：Orca 启动的 agent 自动获得 139 邮箱工具 |
| `orca google status` | 面板连接状态 + `mail139.status` 命令 |
| `gmail search / read / send` | `mail_search / mail_read / mail_send` 等 MCP 工具 |

139 邮箱不提供 Google 式 OAuth API，因此凭据层用官方支持的 **IMAP/SMTP + 客户端授权码**。

## 结构

```
orca-plugin.json        插件清单（trusted-worker + 面板 + 命令 + MCP server + 设置）
src/protocol.ts         面板 <-> worker 契约（声明合并）
src/worker.ts           worker：同步凭据文件、把面板/命令请求转发给打包 CLI
src/panel.tsx           面板：连接状态、保存授权码、最新邮件
mcp/server.mjs          MCP 服务器 + CLI 源码（双模式）
mcp/dist/mail139.cjs    esbuild 打包产物（零依赖单文件，随仓库提交）
build.mjs               构建脚本（node build.mjs）
```

构建依赖（node_modules）安装在插件目录外的 `../mail139-build/`（Orca 插件安装体积
上限 50MiB，node_modules 不能留在插件目录）：

```bash
mkdir -p ../mail139-build && npm install --prefix ../mail139-build
node build.mjs
```

## MCP 工具（Orca agent 可直接调用）

- `mail_status`：IMAP/SMTP 连接状态、收件箱未读数
- `mail_folders`：文件夹列表
- `mail_list`：最新邮件（mailbox / limit / unreadOnly）
- `mail_search`：按发件人、主题、正文等搜索
- `mail_read`：按 uid 读取完整正文
- `mail_send`：SMTP 发信（先向用户确认）
- `mail_configure`：直接写凭据（兜底，通常用面板保存）

## 安装与配置

1. `node build.mjs`（改过 mcp/server.mjs 后需要重新构建）
2. Orca → Settings → Plugins → 安装本目录（开发模式：`ORCA plugin dev watch <本目录>`）
3. 设置里填 139 邮箱地址（如 `your_name@139.com`）
4. 在 139 邮箱网页版：设置 → 账号与安全 → 开启 IMAP/SMTP 服务，生成**客户端授权码**
5. 在 Orca 侧边栏 139 Mail 面板粘贴授权码 → 保存

授权码保存在 Orca 加密 Secrets；同步到本机 `~/.orca139mail/credentials.json`（MCP server 进程从这里读取）。

## 已知边界

- MCP server 是独立 stdio 进程，读不到 Orca Secrets，因此 worker 会把凭据同步写成
  `~/.orca139mail/credentials.json`（mode 0600；Windows 不区分文件权限，请注意机器安全）。
- `mail_read` 按 IMAP 惯例会把邮件标记为已读。
- 默认服务器 `imap.139.com:993` / `smtp.139.com:465`，可在设置里覆盖。
