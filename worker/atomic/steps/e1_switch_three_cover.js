// e1_switch_three_cover · 切换三图封面模式
// 点击「三图」
// 页面辅助注入不随导航保留，使用前先确保注入
await bjhEnsure();

const coverMode = await js(String.raw`
(() => {
  const el = [...document.querySelectorAll('label,button,span,div')].find(x => window.__egoVisible(x) && (x.innerText || '').trim() === '三图');
  if (!el) return false;
  (el.closest('label,button,[role=radio]') || el).click();
  return true;
})()`);
if (!coverMode) throw new Error('three-image cover mode not found');
await wait(1);
