const crypto = await import('node:crypto');
const task = await taskSpace('百家号账号身份核验 ' + crypto.randomBytes(8).toString('hex'));
let result = { ok: false, error: 'identity_unavailable' };
try {
  const page = task.page('p1');
  await page.goto('https://baijiahao.baidu.com/builder/rc/settings/accountSet', { timeout: 45000 });
  await page.waitForSelector('[class*="bjhIdName"]', { timeout: 20000, state: 'visible' });
  const identity = await page.evaluate(() => {
    if (location.origin !== 'https://baijiahao.baidu.com' || !location.pathname.startsWith('/builder/rc/settings/accountSet')) return null;
    const containers = [...document.querySelectorAll('[class*="bjhIDCopy"]')].filter(el => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && el.querySelectorAll('[class*="bjhIdName"]').length === 1;
    });
    if (containers.length !== 1) return null;
    const text = containers[0].querySelector('[class*="bjhIdName"]').textContent || '';
    const matches = [...text.matchAll(/(?:^|\D)(\d{16})(?!\d)/g)].map(match => match[1]);
    return matches.length === 1 ? matches[0] : null;
  });
  if (identity) result = { ok: true, kind: 'baijiahao_id_sha256_v1', value: crypto.createHash('sha256').update('baijiahao-id-v1:' + identity).digest('hex'), display_name: '百家号 ID 尾号 ' + identity.slice(-4) };
} catch {
  result = { ok: false, error: 'identity_unavailable' };
} finally {
  try {
    await task.finish({ keep: [] });
    let closed = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (!(await listTaskSpaces()).some(space => space.id === task.spaceId)) { closed = true; break; }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!closed) result = { ok: false, error: 'space_close_failed' };
  } catch { result = { ok: false, error: 'space_close_failed' }; }
}
console.log('LOCAL_IDENTITY_RESULT ' + JSON.stringify(result));
