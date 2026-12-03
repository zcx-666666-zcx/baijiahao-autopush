# 部署与运行

这是验证阶段的独立部署配置。默认只在服务器回环地址暴露网页入口，不占用现有 Nginx 的 80/443 端口，也不会修改 VPS 上已有站点。

当前产品正转向本机 ego-lite 执行器。`local-agent/agent.mjs` 目前仅能连接设备和检查浏览器，账号身份核验与任务领取尚未启用；不要将下述云端 worker 视为已验证的发布路径。本机执行器使用方法和第三方许可边界见根目录 README。关闭本机后不能执行浏览器发布。

## 本地或 VPS 启动

1. 复制环境文件并生成随机的执行器令牌：

```sh
cp deploy/.env.example deploy/.env
openssl rand -hex 32
chmod 600 deploy/.env
```

把生成的值写入 `WORKER_TOKEN`。验证阶段保持 `REGISTRATION_ENABLED=false` 和 `PUBLISH_ENABLED=false`，并设置 `BOOTSTRAP_ADMIN_USERNAME`、`BOOTSTRAP_ADMIN_PASSWORD` 创建首个管理员；首次登录后可以从环境文件移除初始密码。`MAX_BROWSER_SESSIONS=1` 将浏览器资源限制为单实例，避免占满验证 VPS。

文章生成使用每个用户在应用中填写的模型密钥。部署者须设置 `MODEL_CREDENTIAL_KEY`，它是 32 字节随机值的 URL-safe Base64 编码；缺少或无效时服务端拒绝保存或使用用户密钥。设置 `OPENAI_BASE_URL` 和可选的 `OPENAI_ALLOWED_BASE_URLS`（多个地址以英文逗号分隔），仅允许管理员预先核准的 HTTPS OpenAI 兼容服务。API 和 scheduler 通过同一个 `deploy/.env` 读取这些设置，二者必须使用相同且稳定的加密密钥。不要将真实密钥放入示例、文章、日志或 Git。

**备份与恢复：** `MODEL_CREDENTIAL_KEY` 与数据库分开保存在安全位置，并限制访问；丢失或更换后，现有用户模型密钥将无法解密，需要用户重新填写。恢复数据库时同时恢复对应密钥，密钥轮换须先设计并验证重加密流程，不能直接替换环境变量。数据库备份包含加密后的用户凭据，仍需按敏感数据保护。

2. 构建并启动：

```sh
docker compose -f deploy/compose.yaml up -d --build
```

网页入口默认是 `http://127.0.0.1:18761`，API 健康检查是 `http://127.0.0.1:18761/api/health`。在远程服务器上可通过 SSH 隧道访问：

```sh
ssh -N -L 18761:127.0.0.1:18761 user@server
```

需要接入公网时，在现有 Nginx 中为独立子域名添加反向代理到 `127.0.0.1:18761`，并使用已有证书管理流程。不要把 API、Playwright 调试端口或浏览器资料卷直接暴露到公网。

## 服务边界

- `web` 只提供静态前端和 `/api/` 反向代理。
- `api` 保存用户、文章、素材、发布任务和证据；数据在 `app_data` 卷中。
- `scheduler` 处理到期的自动生成计划；生成后仍须由用户审校文章。
- `worker` 运行 Linux Playwright Chromium；登录态保存在独立的 `browser_profiles` 卷，服务端不会把它写入源码仓库。
- API、调度器和 worker 使用 `egress` 网络访问模型服务或百家号；默认允许外部出站，未配置域名级出口过滤。worker 不映射宿主机端口，默认不提供公网 CDP 或 VNC 接管入口。
- 用户账号、文章、图片和任务必须按用户权限查询；一个百家号账号同一时间只能有一个活动任务。当前浏览器账号仍共享同一个 worker 容器和宿主用户，不满足正式 SaaS 的强租户隔离；在完成独立容器/用户与资源配额改造前，不应打开公开注册。

## 发布状态和恢复

点击百家号最终发布后，如果网络中断或页面结果无法确认，任务必须保持 `unknown`/人工核验状态，不能因租约过期自动再次点击。只有核验到成功页或用户人工确认后，才允许归档。

停止服务前先查看任务状态：

```sh
docker compose -f deploy/compose.yaml ps
docker compose -f deploy/compose.yaml logs --tail=200 api worker
```

数据库和素材都位于 `app_data`。制作一致快照时，先确认没有进行中的浏览器任务，再停止写入服务：

```sh
docker compose -f deploy/compose.yaml stop scheduler worker api
docker run --rm -v deploy_app_data:/source:ro alpine tar -C /source -czf - . | gpg --symmetric --cipher-algo AES256 --output app-data.tar.gz.gpg
docker compose -f deploy/compose.yaml start api scheduler worker
```

这里使用的卷名是默认 Compose 项目名 `deploy` 对应的 `deploy_app_data`；如果部署时修改过项目名，应先用 `docker volume ls` 核对。请将加密备份和解密口令分开保存。浏览器 profile 包含可直接登录账号的敏感状态，除非确有恢复需要，不要备份；如需备份，应使用同样的加密流程单独保护 `deploy_browser_profiles`，不能上传 GitHub。默认 Docker 卷本身**没有应用层加密**；生产环境需要加密磁盘并限制宿主机访问权限。

恢复前停止 API、scheduler 和 worker，并先保留当前卷快照；向新建卷解密恢复并确认内容后，再按 Compose 卷名切换。恢复后检查 `/api/health`、文章、账号及任务状态，所有提交结果未知的任务仍需人工核验。执行恢复时必须避免用旧快照覆盖已发生的发布记录，以免失去防重复提交证据。

## 资源与安全限制

当前 compose 给 API、前端和浏览器 worker 设置了内存、CPU 与进程数上限，适合单实例验证，不代表可承载的正式并发量。VPS 已有其他网站和数据库，部署前先检查磁盘、内存和 Docker 卷；无 swap 时尤其要避免同时启动多个浏览器 profile。

worker 使用与 Playwright 镜像版本对应的官方 `seccomp.playwright-1.65.2.json`，放行 Chromium 用户命名空间所需调用；该文件是完整 seccomp 配置，并非只包含三条调用的片段。浏览器仍以非 root 用户启动，并启用 `chromiumSandbox: true`。此配置来自 [Playwright v1.65.2](https://github.com/microsoft/playwright/blob/v1.65.2/utils/docker/seccomp_profile.json)，升级镜像时应同步核对官方配置。它放宽了 Docker 默认 seccomp 的部分限制，不能被视为正式多租户隔离。

seccomp 之外的 AppArmor、宿主机内核策略也可能拒绝用户命名空间；若 worker 日志仍出现 `BROWSER_START_FAILURE stage=launch category=sandbox_denied`，应检查宿主机审计日志，确认具体拦截来源。不要为了让浏览器启动而使用 `--no-sandbox`、`seccomp=unconfined`、关闭全局 AppArmor 或授予 `SYS_ADMIN`。

配置更改后，在确认没有接管会话或发布任务正在执行时，仅重建 worker：

```sh
docker compose -f deploy/compose.yaml config --quiet
docker compose -f deploy/compose.yaml up -d --no-deps --force-recreate worker
docker compose -f deploy/compose.yaml logs --tail=100 worker
```

再通过应用正常打开账号接管并检查画面、登录和关闭状态。保持 `PUBLISH_ENABLED=false`，上述验证不执行发布；成功运行也不代表正式多租户隔离已完成。

`WORKER_TOKEN` 必须是至少 32 字节的随机值。不要把 `.env`、用户素材、Cookies、浏览器 profile、运行日志或 SSH 密钥提交到公开仓库。

## 当前验证边界

容器配置和项目构建不等同于真实发布验证。云端百家号登录、验证码、最终发布和公开页面核验尚未验证，必须在独立账号、人工确认和平台允许的环境中逐项验证。尚未确认的发布结果不能标记为成功。
