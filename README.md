# 百家号助手

百家号文章生成与发布助手，当前处于内部验证阶段。服务端管理文章、素材和任务；本机执行器计划使用用户本机安装的 ego-lite 执行浏览器操作。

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

## 本机执行器

需要 Node.js 20 或以上，并由用户从 [ego-lite 官方网站](https://lite.ego.app/)自行下载、安装和启动浏览器。本项目不包含或重新分发 ego-lite 浏览器。当前设备一对一绑定账号，设备令牌由服务端生成：

```sh
node local-agent/agent.mjs configure
node local-agent/agent.mjs run
```

配置时在终端交互输入服务地址和设备令牌；非本机服务必须使用 HTTPS。设备凭据保存在用户目录的 `.baijiahao-autopush/device.json`，请勿分享或提交。关闭计算机或本机执行器后，本机浏览器无法继续处理任务。

**目前只实现设备连接和 ego-lite 可用性检查。百家号账号身份核验尚未启用，执行器不会领取或发布任务；真实页面发布尚未验证。** 点击后结果不确定的任务必须保持待核验，不能自动重复提交。

ego-lite 的[开源仓库](https://github.com/citrolabs/ego-lite)包括 MIT 许可的控制层，但浏览器本体是单独分发的闭源应用。其[服务条款](https://lite.ego.app/terms)描述为个人非商业用途，商业产品接入和分发需要先向 Citro 确认并取得必要授权。当前仅作内部验证。

公开仓库不包含密钥、用户数据、Cookies、浏览器 profile、运行日志或 SSH 配置。
