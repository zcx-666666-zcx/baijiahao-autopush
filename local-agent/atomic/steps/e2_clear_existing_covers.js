// e2_clear_existing_covers · 清空现有封面
// 页面辅助注入不随导航保留，使用前先确保注入
await bjhEnsure();

for (let removed = 0; removed < 3; removed++) {
  const marked = await js(String.raw`
(() => {
  const slots = [...document.querySelectorAll('[class*="-three"]')]
    .filter(window.__egoVisible)
    .flatMap(list => [...list.children])
    .filter(window.__egoVisible);
  const slot = slots[0];
  const close = slot?.querySelector('button[aria-label="删除封面"], button[aria-label="移除封面"], [class*="close"], [class*="remove"]');
  if (!close) return false;
  close.setAttribute('data-ego-cover-remove', '1');
  return true;
})()`);
  if (!marked) break;
  try {
    await click('[data-ego-cover-remove="1"]', { label: 'remove existing cover', timeout: 6 });
  } finally {
    await js(String.raw`(() => { const el = document.querySelector('[data-ego-cover-remove="1"]'); if (el) el.removeAttribute('data-ego-cover-remove'); })()`);
  }
  await wait(0.5);
}
