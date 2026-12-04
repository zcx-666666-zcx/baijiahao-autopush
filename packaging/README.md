# 独立客户端构建

本目录构建内嵌 Chromium 和 ego-lite 控制层的新客户端，入口是
`desktop/electron/`。`desktop/README.md` 记录的是历史客户端及其外部
浏览器接入方式，不能作为本版本的安装或使用说明。

在本目录运行 `npm ci` 安装构建依赖。开发期间可运行
`npm run package -- --build-core` 编译内嵌浏览器控制层。

构建应用：

```sh
npm run package -- --platform darwin --arch x64
npm run package -- --platform darwin --arch arm64
npm run package -- --platform win32 --arch x64
```

默认输出到 `packaging/dist/`；使用 `--out <目录>` 指定新的输出目录。
脚本不会覆盖已有的同名构建。应用包含 Electron 的 Chromium 和 ego-lite
控制代码，不需要用户单独安装 Node.js 或 ego-lite。构建过程只收集应用
运行文件及许可证，不收集本机的登录资料、配置或日志。

交付到用户的 Windows 电脑时，统一使用 `D:\Baijiahao-Workspace\` 保存
安装包及解压后的客户端；新版本使用独立文件名或子目录，避免覆盖旧版
和正在运行的程序。构建完成后核对传输文件的 SHA-256。

macOS 构建必须在安装 Swift 命令行工具的 Mac 上执行；脚本按目标架构编译
钥匙串助手，并对助手和应用使用临时签名。Windows 构建包含系统凭据助手。
临时签名不是开发者签名，产物也未公证；其他电脑可能显示系统提示。
钥匙串凭据在重启及升级后的访问需要在目标 Mac 上实际验证。
跨平台构建成功并不代表已在目标系统或处理器上进行实际使用验证。
