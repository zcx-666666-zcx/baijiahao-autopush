const crypto = await import('node:crypto');
const nativeTask = await taskSpace('百家号发布 ' + crypto.randomBytes(8).toString('hex'));
const task = { id: nativeTask.spaceId };
const page = nativeTask.page('p1');
const openOrReuseTab = async url => { await page.goto(url, { timeout: 45000, waitUntil: 'domcontentloaded' }); return page.url(); };
const pageInfo = async () => ({ url: await page.url(), title: await page.title() });
const waitForElement = async (selector, opts = {}) => page.waitForSelector(selector, { timeout: (opts.timeout || 10) * 1000, state: 'attached' });
const js = async code => page.evaluate(code);
const click = async (selector, opts = {}) => page.click(selector, { timeout: (opts.timeout || 15) * 1000, label: opts.label || '操作百家号页面' });
const wait = async seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));
const uploadFile = async (selector, file) => page.setInputFiles(selector, file);
const pressKey = async key => page.keyboard.press(key);
const typeText = async text => page.keyboard.insertText(text);
const cliLog = message => {
  if (message.startsWith('EXECUTE_PUBLISH_CLICKED ')) console.log('LOCAL_CLICKED');
  if (message.startsWith('EXECUTE_PUBLISH_AFTER ')) {
    try {
      const value = JSON.parse(message.slice('EXECUTE_PUBLISH_AFTER '.length));
      console.log('LOCAL_RECEIPT ' + JSON.stringify({ url: String(value.url || '').split(/[?#]/)[0], publish_confirmed: value.publish_confirmed === true, clicked: true, evidence: value.successUrl ? 'success_url' : value.successText ? 'success_text' : '' }));
    } catch {}
  }
};
async function readBoundIdentity() {
  const settings = await nativeTask.newPage();
  try {
    await settings.goto('https://baijiahao.baidu.com/builder/rc/settings/accountSet', { timeout: 45000, waitUntil: 'domcontentloaded' });
    await settings.waitForSelector('[class*="bjhIdName"]', { timeout: 20000, state: 'visible' });
    const identity = await settings.evaluate(() => {
      if (location.origin !== 'https://baijiahao.baidu.com' || !location.pathname.startsWith('/builder/rc/settings/accountSet')) return null;
      const containers = [...document.querySelectorAll('[class*="bjhIDCopy"]')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && el.querySelectorAll('[class*="bjhIdName"]').length === 1;
      });
      if (containers.length !== 1) return null;
      const matches = [...(containers[0].querySelector('[class*="bjhIdName"]').textContent || '').matchAll(/(?:^|\D)(\d{16})(?!\d)/g)].map(m => m[1]);
      return matches.length === 1 ? matches[0] : null;
    });
    if (!identity) throw new Error('身份不可核验');
    return { kind: 'baijiahao_id_sha256_v1', value: crypto.createHash('sha256').update('baijiahao-id-v1:' + identity).digest('hex') };
  } finally { await settings.close(); }
}
