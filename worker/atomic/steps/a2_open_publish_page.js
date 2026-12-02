// a2_open_publish_page · 打开发布页
// openOrReuseTab · builder/rc/edit?type=news

await openOrReuseTab(PAGE_URL, { wait: true, timeout: 40 });
// 导航会清掉页面级注入，打开后立刻重新确保；后续步骤各自也会再 probe 一次
await bjhEnsure();

