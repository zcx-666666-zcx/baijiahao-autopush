# 百家号助手

面向多用户的百家号文章生成与云端发布验证产品。当前版本提供用户注册登录、文章与素材管理、百家号账号和发布任务接口，以及 Linux Playwright 浏览器执行器的基础接入。

## 快速启动

需要 Docker Compose、Node.js 20+ 和 Python 3.12+（本地开发时）。

```sh
cp deploy/.env.example deploy/.env
openssl rand -hex 32
# 将随机值写入 deploy/.env 的 WORKER_TOKEN
chmod 600 deploy/.env
docker compose -f deploy/compose.yaml up -d --build
```

默认只从服务器本机的 `127.0.0.1:18761` 提供网页入口。完整的服务器、Nginx、备份和状态恢复说明见 [deploy/README.md](deploy/README.md)。

## 运行边界

浏览器登录态按账号持久化在私有卷中；真实百家号登录、验证、最终发布和公开页面核验需要独立账号与人工确认。点击后结果不确定的任务必须保持待核验，不能自动重复提交。

公开仓库不包含密钥、用户数据、Cookies、浏览器 profile、运行日志或 SSH 配置。
