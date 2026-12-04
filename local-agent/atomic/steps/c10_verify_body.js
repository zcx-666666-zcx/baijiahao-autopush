// c10_verify_body · 校验正文图片数
// checkpoint body_ready · 必须恰好 4 张

const bodySources = await readBodySources();
if (!Array.isArray(bodySources) || bodySources.length !== 4) throw new Error('body image contract failed: ' + bodySources.length);
await requirePreparedBody();
await checkpoint('body_ready', { bodySources });
