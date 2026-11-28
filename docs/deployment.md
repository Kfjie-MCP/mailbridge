# 部署 MailBridge

需要 Python、Node.js 24+ 和 HTTPS 反向代理。部署模板使用 `/opt/mcp/mailbridge`，共享授权页面安装到 `/opt/mcp/auth-ui`，参见 [Auth UI 部署](https://github.com/Kfjie-MCP/auth-ui/blob/main/docs/deployment.md)。

## 配置

复制根目录 `.env.example` 为 `.env`，设置自己的 `PUBLIC_URL`。systemd 模板通过 `EnvironmentFile` 加载该文件。

`.env` 设为 `0600` 并归服务用户所有：`sudo chown mailbridge-mcp:mailbridge-mcp .env && chmod 600 .env`。Python SDK 也会读取工作目录中的 `.env`，仅允许 root 读取会导致启动失败。

| 配置 | 用途 |
| --- | --- |
| `PUBLIC_URL` | 公网 HTTPS origin，例如 `https://mcp.example.com`，不含服务路径 |
| `MAILBRIDGE_HOME` | 邮箱配置目录，服务模板使用 `/var/lib/mailbridge/.mailbridge` |
| `MAILBRIDGE_TOKEN_FILE` | HTTP 后端访问令牌文件 |
| `OAUTH_PASSWORD_FILE` | 授权页面的连接密码文件 |
| `UPSTREAM_TOKEN_FILE` | 网关访问邮件后端的令牌文件 |

模板中的令牌、连接密码和 OAuth 数据库均位于 `/var/lib/mailbridge`。创建专用用户 `mailbridge-mcp`，状态目录设为 `0700`，凭据文件设为 `0600`。远程访问令牌至少 32 字符。

## 安装

在项目根目录执行：

```bash
python3 -m venv .venv
.venv/bin/pip install -r deploy/requirements.txt
cd gateway
npm ci --omit=dev
npm run check
cd ..
```

交互式配置邮箱：

```bash
sudo -u mailbridge-mcp env HOME=/var/lib/mailbridge \
  MAILBRIDGE_HOME=/var/lib/mailbridge/.mailbridge \
  .venv/bin/python upstream/server/setup.py
```

安装服务与路由：

```bash
sudo install -m 0644 deploy/mailbridge-mcp.service /etc/systemd/system/
sudo install -m 0644 gateway/deploy/mailbridge-oauth.service /etc/systemd/system/
sudo install -m 0644 gateway/deploy/mailbridge-locations.conf /etc/nginx/snippets/
sudo systemctl daemon-reload
sudo systemctl enable --now mailbridge-mcp mailbridge-oauth
```

在自己的 Nginx HTTPS server 中引用上述路由片段和 Auth UI 静态资源片段，检查配置后 reload。后端监听 `127.0.0.1:18760`，网关监听 `127.0.0.1:4204`。

## 日期排序

搜索先对全部匹配邮件按实际时间排序，再应用数量限制；无有效 Date 头时使用 INTERNALDATE。支持 SORT 的邮箱优先使用服务器排序，其余邮箱只读获取日期元数据。

`date-index.sqlite3` 位于邮箱配置目录，仅缓存邮箱标识、UIDVALIDITY、UID 和时间戳，权限为 `0600`。重启后可复用，邮箱 UIDVALIDITY 变化时失效。邮件正文不进入此索引。

## 附件下载

升级时同时部署 Python HTTP 适配器和 Node 网关，并更新 `gateway/deploy/mailbridge-locations.conf`：`/mailbridge/downloads/` 必须代理到网关，不能映射为公开静态目录。该路由关闭访问日志，避免记录下载凭证。

远程工具忽略 `dest_dir`，先将附件保存到服务用户的 `~/Downloads/mailbridge/`，再创建只读下载副本。副本和凭证哈希位于 OAuth 数据库旁的 `attachment-links/`，目录权限为 `0700`、文件为 `0600`。下载链接最长有效 1 小时；OAuth 访问令牌过期或撤销后立即拒绝下载。过期副本每分钟清理，重启后仍校验有效期。单文件上限 128 MiB，临时副本总计最多 1 GiB、256 个链接。

工具同时返回 JSON `download_url` / `expires_at` 和标准 MCP `resource_link`，无需把附件 Base64 内容放入模型上下文。下载响应支持 GET、HEAD、Range 和中文文件名；使用 `attachment` 与 `no-store` 响应头。

```bash
cd gateway
npm test
```

## 运行检查

```bash
systemctl status mailbridge-mcp mailbridge-oauth
curl -fsS http://127.0.0.1:4204/healthz
```

修改邮箱配置后重启邮件后端。连接密码与邮箱应用授权码用途不同，客户端只需要前者。

## MailBridge 数据和实例恢复

OAuth 网关和恢复命令共用 `gateway/src/storage.mjs`。默认业务状态在 `/var/lib/mailbridge`，邮箱设置是 `.mailbridge/accounts.json`，已连接的 Graph 邮箱刷新令牌在 `.mailbridge/tokens/`。网关保存注册客户端和有效的访问、刷新授权；实例恢复后仍可使用。尚未完成的 OAuth 审批会重新发起。邮件原件留在邮箱，日期索引、服务器下载副本和限时下载链接按需重新生成。

```bash
cd /opt/mcp/mailbridge/gateway
sudo npm run data:recovery -- describe
sudo npm run data:recovery -- check
sudo npm run data:recovery -- export /path/to/new-private-directory
sudo npm run data:recovery -- verify /path/to/export
```

导出在线捕获 OAuth SQLite，并保存邮箱配置、Graph 令牌、审批密码、上游 Bearer 凭据、私有环境文件、两份 systemd 单元及 drop-in。归档包含可登录的敏感数据，应放入加密仓库。标准部署可根据 `state/`、`config/` 和 `deploy/` 恢复。先校验，然后把 `state/` 的内容放到空的状态目录，归还给服务用户 `mailbridge-mcp` 并保持文件 0600、目录 0700。将 `config/runtime.env` 安装为项目 `.env`，将单元文件安装到 systemd。按本页上文安装 MCP Auth UI、项目依赖和入口路由，再启动服务。若服务单元自定义了数据库、邮箱目录或凭据路径，导出时用相同的环境变量指定，恢复时按单元实际路径安装对应文件。
