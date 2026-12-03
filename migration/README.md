# 原项目数据离线导出

工具只读取用户选择的展会资料与百家号待发布稿，不连接服务、不修改原文件，也不包含模型密钥、浏览器资料或发布历史。导出包包含文章及所选图片，属于可能含私人资料的文件，请仅导入自己的工作台。

在独立产品仓库根目录安装 `migration/requirements.txt` 的依赖后，先列出原项目的展会 ID：

```sh
python -m migration.export_legacy --source '/原项目路径' --list-exhibitions
```

只导出指定展会：

```sh
python -m migration.export_legacy --source '/原项目路径' --output '/保存目录/展会迁移.zip' --exhibition '展会ID'
```

可重复 `--exhibition`；如需导出文章，可重复添加 `--article '/原项目路径/文章生成系统/各平台待发布文章/baijiahao/展会/文章.md'` 并明确提供 `--include-contact-image`。文章必须属于所选展会，且原稿第二张联系方式图与原配置一致。原稿中四张图会重新编码为 PNG 并移除文件元数据；图像本身的文字和内容仍然保留。导出文件不得保存在原项目中，也不会覆盖已有文件。

ZIP 的 `manifest.json` 使用 schema_version 1；展会字段按白名单导出，图片以内容摘要命名。导入工作台前须预览和确认；文章作为未核对草稿，导出或导入不会创建发布任务。单包最多 100 场展会、100 篇文章、100 MB 图片，单图最多 10 MB / 2500 万像素。事实资料中的“信息缺失”标记会保留在展会字段中，但不加入文章参考资料。
