# 本机执行器

本模块目前提供设备配对、账号身份候选识别、连接状态和浏览器依赖检查，**尚不能领取或发布文章**。百家号后台账号身份及发布流程尚未完成端到端实机验证；在验证通过前，程序会保持阻断，不会领取任务或点击发布。

需要 Node.js 20 或更新版本。用户需自行安装并启动 ego-lite；本项目不包含或分发 ego-lite 浏览器。ego-lite 的第三方商业使用许可需要单独确认。

```sh
node local-agent/agent.mjs configure
node local-agent/agent.mjs identify
node local-agent/agent.mjs run
```

`configure` 在终端输入服务地址与设备令牌。远程服务必须是 HTTPS，本机开发允许 loopback HTTP。设备令牌来自云端设备管理，仅显示一次；不要把它放进命令参数或发送给其他人。

在云端将设备绑定账号，并在 ego-lite 登录百家号后，`identify` 读取账号设置页的百家号 ID，向服务端上报固定前缀 SHA-256 摘要和 ID 尾四位。该 ID 字段是当前页面实测候选而非平台官方稳定接口，页面变化或无法唯一识别时会停止；用户须核对尾号并在云端明确确认。完整 ID 不会写入日志或传给服务端。

macOS/Linux 的本机配置位于 `~/.baijiahao-autopush/device.json`，目录和文件分别要求 0700 和 0600；这是文件权限保护，**不是系统钥匙串加密**。Windows 使用当前系统用户的 DPAPI 加密服务地址和设备令牌，密文位于用户目录下 `.baijiahao-autopush/device.dpapi`；其他 Windows 账户不能直接解密。旧版 Windows 明文 `device.json` 不会自动沿用或删除，应先撤销旧设备并安全删除后重新配对。设备丢失或疑似泄露时，应从云端撤销该设备令牌。

桌面客户端可以通过 stdin 发送配置 JSON（结束 stdin 后读取），避免将令牌暴露在进程参数中：

```text
node local-agent/agent.mjs configure --stdin-json
```

输入为单个 JSON 对象，包含 `url` 与 `token`。标准输出是 JSON 行，含 `state` 和 `message`；执行器运行时会定期报告连接状态。不要把 stdin 内容或配置文件加入日志。
