# Windows 更新发布约定

客户端已内置 Ed25519 发布公钥。对应私钥仅保存在发布者 Mac 的 `~/.local/share/baijiahao-release-signing/release-ed25519.pem`，权限为 600；私钥不得放进仓库、更新站点或客户端。需要为私钥制作受保护的离线备份；若私钥丢失，目前必须通过手动安装含新公钥的客户端恢复更新。

固定清单位于 `https://zhanhui.cloud/baijiahao/releases/windows/latest.json`，包也必须位于该 HTTPS 目录下，且禁止重定向。清单为 JSON：`version`（三段数字版本）、`url`、`sha256`（小写 64 位）、`size`（字节数）和 `signature`（Ed25519 签名的 base64）。签名的 UTF-8 内容必须逐字按以下顺序拼接，每行以 LF 结尾：

```text
baijiahao-update-v1
<version>
<url>
<sha256>
<size>
```

ZIP 应包含 `Baijiahao Workspace-win32-x64/` 及其完整 Electron 构建产物。在 Mac 上运行 `node packaging/sign-windows-release.mjs <ZIP路径> <新输出目录>`，脚本校验包内应用版本与项目版本一致，并生成带版本号的 ZIP 和签名清单。发布时先上传包并核对摘要，最后上传经签名的清单。清单和更新包必须由发布者保护；源码更新或构建不会自动发布更新。

客户端验证签名、限制版本倒退及包大小，并在下载后和安装前各校验一次摘要。安装器在独立的 `versions/<version>/` 中展开，保留旧版本及用户资料，再更新工作区快捷方式并启动新版。若用户关闭期间仍在运行发布任务，应先完成或中止任务后再更新。更新前需在目标 Windows 机器上验证完整流程；程序代码签名及发行证书仍需另行配置。
