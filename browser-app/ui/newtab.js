'use strict';

async function navigate(value) {
  if (!value.trim()) return;
  const error = document.getElementById('error');
  try {
    if (!window.newtab) throw new Error('浏览器未连接');
    const result = await window.newtab.navigate(value.trim());
    if (result?.ok === false) throw new Error(result.message || '无法打开');
    error.hidden = true;
  } catch (reason) { error.textContent = reason?.message || '无法打开，请重试'; error.hidden = false; }
}
document.getElementById('search').addEventListener('submit', event => {
  event.preventDefault(); void navigate(document.getElementById('query').value);
});
for (const button of document.querySelectorAll('[data-url]')) button.addEventListener('click', () => void navigate(button.dataset.url));
