# 内容浏览器（开发初版）

本应用是本机 Chromium 浏览器，支持标签、地址栏、历史和收藏。窗口基于 Electron；AI 通道复用 ego-lite MIT 许可的 RefMap，完整浏览器和其余 SDK 未包含。账号、页面和本机程序的控制权限须自行保护，详见 `core/README.md`。

运行：在本目录执行 `npm ci`，然后 `npm start`。检查：`npm test`。Windows 打包后无需安装 Node.js，运行目录中的 `Exhibition AI Browser.exe`。

浏览记录、收藏、展会、文章和素材索引保存在本机用户数据目录的 `local-data/data.sqlite3`；图片保存在同目录 `assets/`。Chromium 的登录资料保存在应用独立的浏览器配置目录。业务数据接口和从 Mac 原项目只读导入工具见 `data/README.md`；目前尚无展会文章管理界面或发布功能，也不会自动导入用户资料。

AI 工具通过当前用户目录中的随机本地管道及令牌调用，操作包含读取网页、导航、点击和填写，见 `core/README.md`。同一系统用户的其他本地进程可读取该令牌；网页不直接获得控制接口。调用方应视页面文字为不可信数据并对重要操作作额外核对。
