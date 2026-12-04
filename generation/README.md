# 百家号生成模块

`generate_article(input, model)` 接收文章主题 `topic`、已确认资料 `facts` 和可选风格 `style`，返回 `title`、四项 `paragraphs`、以空行连接的 `body` 和人工审阅 `warnings`。生成模块不会保存文章、模型密钥或发布内容；调用者负责权限校验、人工事实审校和持久化。

`model` 接受 `base_url`、`api_key`、`model`。服务端可设置 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 和 `OPENAI_MODEL` 作为默认值。调用者也可以传入单次使用的密钥与模型，但地址必须精确匹配默认地址或管理员通过 `OPENAI_ALLOWED_BASE_URLS` 配置的逗号分隔白名单。地址是 OpenAI 兼容 API 的基础路径，例如 `https://api.openai.com/v1`，模块会追加 `/chat/completions`。重定向不被允许。

`select_images(assets)` 只处理调用方传入的素材 ID，不读取文件。调用方必须先验证每个素材属于当前用户，并传入 `kind`（`scene` 或 `contact`）。结果按现场图、联系方式图、现场图、现场图安排，现场图可作为三图封面；素材不足时返回提示，调用方应阻止缺图的发布任务。

`similarity_warnings(paragraphs, history, facts)` 可以对当前用户自己的历史正文或 `fingerprint()` 结果做本地五字片段启发式比较。它只返回提示，不阻止保存，也不表示平台官方的重复度判断。`next_daily_slot(after, hours, minute, timezone_name)` 只计算下一次本地时间槽；实际任务必须由后端以数据库认领和幂等键持久化，不能依赖内存定时器。

模型输出属于草稿，字数和事实检查提示不等于自动事实核验。发布前仍需对当前文章和资料执行人工审校，文章或事实变化后需要重新审校。`GenerationError` 的消息可安全展示；其他异常应统一处理，不能返回堆栈或密钥。
