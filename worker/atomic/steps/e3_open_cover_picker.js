// e3_open_cover_picker · 打开封面选择器
// 页面辅助注入不随导航保留，使用前先确保注入
await bjhEnsure();

const targetMarked = await js(String.raw`
(() => {
  const slots = [...document.querySelectorAll('[class*="-three"]')]
    .filter(window.__egoVisible)
    .flatMap(list => [...list.children])
    .filter(window.__egoVisible);
  const slot = slots[0];
  if (!slot) return false;
  const target = slot.querySelector('button[aria-label="更换封面"]') || slot;
  target.scrollIntoView({ block: 'center', behavior: 'auto' });
  target.setAttribute('data-ego-cover-target', '1');
  return true;
})()`);
if (!targetMarked) throw new Error('cover picker target not found');
try {
  await clickCoverTarget('[data-ego-cover-target="1"]', 'open cover picker');
} finally {
  await js(String.raw`(() => { const el = document.querySelector('[data-ego-cover-target="1"]'); if (el) el.removeAttribute('data-ego-cover-target'); })()`);
}
for (let attempt = 0; attempt < 15 && !(await coverModalOpen()); attempt++) await wait(1);
if (!(await coverModalOpen())) throw new Error('cover modal not visible');

await waitFocusedCoverCrop();
