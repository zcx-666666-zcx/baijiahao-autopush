'use strict';

const { BrowserWindow, session } = require('electron');

const origin = 'https://baijiahao.baidu.com';
const publicUrl = workId => `${origin}/s?id=${workId}`;

function isWorkPage(address, workId) {
  try {
    const url = new URL(address);
    const ids = url.searchParams.getAll('id');
    return url.origin === origin && !url.username && !url.password &&
      url.pathname === '/s' && ids.length === 1 && ids[0] === workId;
  } catch { return false; }
}

function readArticlePage() {
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
  const titles = [...document.querySelectorAll('h1, .article-title')].filter(visible);
  const bodies = [...document.querySelectorAll('.article-content, #article-content')].filter(visible);
  if (!bodies.length) bodies.push(...[...document.querySelectorAll('article')].filter(visible));
  const paragraphs = bodies.length === 1
    ? [...bodies[0].querySelectorAll('p')].filter(visible).map(element => element.innerText.trim()).filter(Boolean)
    : [];
  return {
    blocked: /安全验证|访问受限|访问异常|请完成验证/.test(document.title),
    titles: titles.slice(0, 10).map(element => element.innerText.trim().slice(0, 512)),
    paragraphs: paragraphs.length === 4 ? paragraphs.map(value => value.slice(0, 100_001)) : []
  };
}

const normalize = value => value.normalize('NFC').replace(/\s+/gu, ' ').trim();
let publicSession;

function getPublicSession() {
  if (publicSession) return publicSession;
  publicSession = session.fromPartition('studio-publication-public-check', { cache: false });
  publicSession.setPermissionRequestHandler((_web, _permission, reply) => reply(false));
  publicSession.setPermissionCheckHandler(() => false);
  publicSession.on('will-download', event => event.preventDefault());
  return publicSession;
}

async function verifyPublicArticle({ workId, title, body }) {
  if (typeof workId !== 'string' || !/^\d{1,40}$/.test(workId)) throw new Error('作品 ID 无效');
  const expected = body.split(/\n\s*\n/).map(normalize).filter(Boolean);
  if (expected.length !== 4) throw new Error('本机文章缺少可核对的四段正文');

  const isolatedSession = getPublicSession();
  await isolatedSession.clearStorageData();
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      session: isolatedSession, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false
    }
  });
  const web = window.webContents;
  web.setAudioMuted(true);
  web.setWindowOpenHandler(() => ({ action: 'deny' }));
  const preventUnexpectedNavigation = (event, fallbackUrl) => {
    if (!isWorkPage(event.url ?? fallbackUrl, workId)) event.preventDefault();
  };
  web.on('will-navigate', preventUnexpectedNavigation);
  web.on('will-redirect', preventUnexpectedNavigation);
  let statusCode = 0;
  web.on('did-navigate', (_event, _url, responseCode) => { statusCode = responseCode; });

  let timeout;
  const check = async () => {
    try { await web.loadURL(publicUrl(workId)); }
    catch { throw new Error('匿名会话无法打开该作品，公开状态待核验'); }
    if (statusCode !== 200 || !isWorkPage(web.getURL(), workId)) throw new Error('公开页面响应或作品 ID 无法确认');
    const deadline = Date.now() + 5_000;
    do {
      const page = await web.executeJavaScriptInIsolatedWorld(142003, [{ code: `(${readArticlePage.toString()})()` }]);
      if (page.blocked) throw new Error('匿名访问遇到百度安全验证，公开状态待核验');
      if (!isWorkPage(web.getURL(), workId) || statusCode !== 200) throw new Error('公开页面已跳转，公开状态待核验');
      const exactTitle = page.titles.some(value => normalize(value) === normalize(title));
      const actual = page.paragraphs.map(normalize);
      if (exactTitle && expected.every((value, index) => value === actual[index]) && actual.length === expected.length) {
        return { workId };
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    } while (!web.isDestroyed() && Date.now() < deadline);
    throw new Error('匿名页面未读到完整且一致的标题和正文，公开状态待核验');
  };
  try {
    return await Promise.race([
      check(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('匿名核验超时，公开状态待核验')), 20_000);
      })
    ]);
  } finally {
    clearTimeout(timeout);
    if (!window.isDestroyed()) window.destroy();
    await isolatedSession.clearStorageData().catch(() => {});
  }
}

module.exports = { verifyPublicArticle };
