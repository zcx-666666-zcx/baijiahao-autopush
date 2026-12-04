const SUCCESS = /^https:\/\/baijiahao\.baidu\.com\/builder\/rc\/clue(?:[/?#]|$)/;

// beforeSubmit must durably record an unknown outcome before any click occurs.
export async function submitPreparedArticle({ page, article, assertContext, beforeSubmit, sealForSubmit,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)), timeout = 30000 }) {
  if (!page || !article || typeof article.title !== 'string' || !article.title ||
      typeof assertContext !== 'function' || typeof beforeSubmit !== 'function' ||
      typeof sealForSubmit !== 'function') {
    throw new Error('发布条件不满足');
  }
  await assertContext();
  const gate = await page.evaluate(() => {
    const title = document.querySelector('[data-ego-bjh-title="1"]');
    const matches = [...document.querySelectorAll('button')].filter(button => {
      const rect = button.getBoundingClientRect(), style = getComputedStyle(button);
      return (button.innerText || '').trim() === '发布' && rect.width > 0 && rect.height > 0 &&
        style.display !== 'none' && style.visibility !== 'hidden';
    });
    if (matches.length !== 1 || matches[0].disabled) return { ready: false };
    matches[0].scrollIntoView({ block: 'center', inline: 'center' });
    const rect = matches[0].getBoundingClientRect();
    return { ready: true, title: (title?.innerText || '').trim(), x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  if (typeof page.targetId !== 'string' || !gate?.ready || gate.title !== article.title ||
      !Number.isFinite(gate.x) || !Number.isFinite(gate.y)) {
    throw new Error('发布前标题或按钮核对未通过');
  }
  await assertContext();
  await beforeSubmit();
  try {
    const dispatched = await sealForSubmit({ targetId: page.targetId, x: gate.x, y: gate.y });
    if (!dispatched?.dispatched) return { state: 'unknown' };
    const until = Date.now() + Math.max(0, timeout);
    do {
      const url = await page.url();
      if (SUCCESS.test(url)) return { state: 'confirmed', url, evidence: 'success_url' };
      await pause(1000);
    } while (Date.now() < until);
  } catch {}
  return { state: 'unknown' };
}
