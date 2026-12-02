import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const base = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(process.env.DATA_DIR || path.join(base, '..', 'data'));
const profileDir = path.resolve(process.env.PROFILE_DIR || path.join(dataDir, 'profiles'));
const backend = (process.env.BACKEND_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const token = process.env.WORKER_TOKEN || '';
const port = Number(process.env.WORKER_PORT || 8001);
const listenHost = process.env.WORKER_HOST || '127.0.0.1';
const maxBrowserSessions = 1;
const loginIdleTimeoutMs = 60000;
const publishEnabled = process.env.PUBLISH_ENABLED === 'true';
const sessions = new Map();
const busy = new Set();
const pendingStarts = new Map();
let claimInFlight = false;
const closedNotifications = new Map();
const publishUrl = 'https://baijiahao.baidu.com/builder/rc/edit?type=news&is_from_cms=1';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);

if (token.length < 32) throw new Error('WORKER_TOKEN must have at least 32 characters');
await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });

function authorized(req) {
  const provided = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${token}`);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function browserFailure(stage, error) {
  const message = String(error?.message || '');
  const category = /no usable sandbox|user namespace|new namespace|operation not permitted/i.test(message) ? 'sandbox_denied'
    : /executable doesn't exist|failed to launch.*executable|enoent/i.test(message) ? 'browser_unavailable'
    : /eacces|permission denied/i.test(message) ? 'permission_denied'
    : /enospc|no space left/i.test(message) ? 'storage_full'
    : /enomem|out of memory/i.test(message) ? 'resource_exhausted'
    : /err_name_not_resolved|err_dns/i.test(message) ? 'dns_failure'
    : /err_connection|err_internet_disconnected|err_proxy/i.test(message) ? 'network_failure'
    : /timeout/i.test(message) ? 'timeout'
    : /target page.*closed|browser.*closed/i.test(message) ? 'browser_closed'
    : 'other';
  console.error(`BROWSER_START_FAILURE stage=${stage} category=${category}`);
}

async function requestBackend(endpoint, body) {
  const response = await fetch(`${backend}${endpoint}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`backend request failed (${response.status})`);
  return await response.json();
}

async function notifySessionClosed(session, status) {
  if (!session?.sessionId) return;
  const key = `${session.accountId}:${session.sessionId}`;
  closedNotifications.set(key, { account_id: session.accountId, user_id: session.userId, session_id: session.sessionId, status });
  await flushClosedNotifications();
}

async function flushClosedNotifications() {
  for (const [key, notification] of closedNotifications) {
  try {
      await requestBackend(`/internal/worker/sessions/${encodeURIComponent(notification.account_id)}/closed`, {
        user_id: notification.user_id,
        session_id: notification.session_id,
        status: notification.status,
      });
      closedNotifications.delete(key);
    } catch {
      // The notification remains queued and is retried with the next worker loop.
    }
  }
}

async function state(job, value, extra = {}) {
  return requestBackend(`/internal/worker/jobs/${encodeURIComponent(job.id)}/state`, { state: value, ...extra });
}

function profilePath(userId, accountId) {
  if (!validId(String(userId)) || !validId(String(accountId))) throw new Error('invalid account identifier');
  return path.join(profileDir, String(userId), String(accountId));
}

function allowedUrl(url) {
  if (url === 'about:blank') return true;
  try {
    const parsed = new URL(url);
    const domains = ['baidu.com', 'bdimg.com', 'bdstatic.com', 'baidustatic.com', 'bcebos.com', 'baidubce.com'];
    return ['https:', 'http:'].includes(parsed.protocol) && domains.some(d => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`));
  } catch { return false; }
}

async function openBrowser(userId, accountId) {
  const dir = profilePath(userId, accountId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const context = await chromium.launchPersistentContext(dir, {
    headless: true, chromiumSandbox: true, viewport: { width: 1280, height: 800 },
    acceptDownloads: false,
  });
  await context.route('**/*', route => allowedUrl(route.request().url()) ? route.continue() : route.abort());
  const page = context.pages()[0] || await context.newPage();
  const session = { context, page, userId: String(userId), accountId: String(accountId), sessionId: '', timer: null, closing: false };
  const bindPage = next => {
    session.page = next;
    next.on('close', () => {
      if (session.page === next) session.page = context.pages().filter(candidate => !candidate.isClosed()).at(-1);
    });
  };
  for (const existing of context.pages()) bindPage(existing);
  context.on('page', bindPage);
  context.on('close', () => {
    if (session.closing) return;
    if (session.timer) clearTimeout(session.timer);
    if (sessions.get(session.accountId) === session) sessions.delete(session.accountId);
    busy.delete(session.accountId);
    void notifySessionClosed(session, 'login_required');
  });
  return session;
}

function touchSession(session) {
  if (session.timer) clearTimeout(session.timer);
  session.timer = setTimeout(async () => {
    if (sessions.get(session.accountId) !== session || session.closing) return;
    const status = await editorConnected(session.page).catch(() => false) ? 'connected' : 'login_required';
    await closeLoginSession(session.accountId, session, status);
  }, loginIdleTimeoutMs);
}

async function closeLoginSession(accountId, session, status) {
  if (sessions.get(accountId) !== session) return true;
  session.closing = true;
  try {
    await session.context.close();
  } catch {
    session.closing = false;
    touchSession(session);
    return false;
  }
  if (session.timer) clearTimeout(session.timer);
  sessions.delete(accountId);
  busy.delete(accountId);
  await notifySessionClosed(session, status);
  return true;
}

async function editorConnected(page) {
  if (!page.url().startsWith('https://baijiahao.baidu.com/')) return false;
  try { return await page.locator('#ueditor_0').count() > 0; } catch { return false; }
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16384) throw new Error('request too large');
  }
  return raw ? JSON.parse(raw) : {};
}

function respond(res, code, value) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(value));
}

async function sessionRequest(req, res, accountId, operation) {
  if (!validId(accountId)) return respond(res, 400, { error: 'invalid account' });
  const data = req.method === 'POST' ? await readJson(req) : {};
  if (operation === 'start' && req.method === 'POST') {
    if (!validId(String(data.user_id)) || !validId(String(data.session_id))) return respond(res, 400, { error: 'invalid user or session' });
    const existing = sessions.get(accountId);
    if (existing) {
      if (existing.userId !== String(data.user_id) || existing.sessionId !== String(data.session_id)) return respond(res, 409, { error: 'account busy' });
      touchSession(existing);
      return respond(res, 200, { started: true, session_id: existing.sessionId });
    }
    const pending = pendingStarts.get(accountId);
    if (pending) {
      if (pending.userId !== String(data.user_id) || pending.sessionId !== String(data.session_id)) return respond(res, 409, { error: 'account busy' });
      return respond(res, 409, { error: 'browser starting' });
    }
    if (busy.has(accountId)) return respond(res, 409, { error: 'account busy' });
    if (busy.size + Number(claimInFlight) >= maxBrowserSessions) {
      await notifySessionClosed({ accountId, userId: String(data.user_id), sessionId: String(data.session_id) }, 'login_required');
      return respond(res, 409, { error: 'browser capacity reached' });
    }
    busy.add(accountId);
    pendingStarts.set(accountId, { userId: String(data.user_id), sessionId: String(data.session_id) });
    try {
      const session = await openBrowser(data.user_id, accountId);
      session.sessionId = String(data.session_id);
      sessions.set(accountId, session);
      try {
        await session.page.goto(publishUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      } catch (error) {
        browserFailure('navigate', error);
        await closeLoginSession(accountId, session, 'login_required');
        return respond(res, 503, { error: 'browser page did not open' });
      }
      touchSession(session);
      return respond(res, 200, { started: true, session_id: session.sessionId });
    } catch (error) {
      browserFailure('launch', error);
      const opened = sessions.get(accountId);
      if (opened) await closeLoginSession(accountId, opened, 'login_required');
      else {
        busy.delete(accountId);
        await notifySessionClosed({ accountId, userId: String(data.user_id), sessionId: String(data.session_id) }, 'login_required');
      }
      return respond(res, 503, { error: 'browser start failed' });
    } finally {
      pendingStarts.delete(accountId);
    }
  }
  const session = sessions.get(accountId);
  if (!session) return respond(res, 404, { error: 'session not found' });
  const requestUser = req.method === 'POST' ? data.user_id : new URL(req.url, 'http://worker').searchParams.get('user_id');
  const requestSession = req.method === 'POST' ? data.session_id : new URL(req.url, 'http://worker').searchParams.get('session_id');
  if (session.userId !== String(requestUser) || session.sessionId !== String(requestSession)) return respond(res, 403, { error: 'forbidden' });
  if (operation === 'screenshot' && req.method === 'GET') {
    let bytes;
    const targetPage = session.page;
    try {
      if (!targetPage || targetPage.isClosed()) throw new Error('page closed');
      bytes = await targetPage.screenshot({ type: 'jpeg', quality: 65 });
    } catch (error) {
      const message = String(error?.message || '');
      const replacement = session.page && session.page !== targetPage && !session.page.isClosed();
      const ended = !replacement && (!targetPage || targetPage.isClosed() || /page closed|target page.*closed|browser.*closed|crashed/i.test(message));
      console.error(`BROWSER_SCREENSHOT_FAILURE category=${ended ? 'session_ended' : /timeout/i.test(message) ? 'timeout' : 'other'}`);
      if (ended) {
        const closed = await closeLoginSession(accountId, session, 'login_required');
        return respond(res, closed ? 410 : 503, { error: closed ? 'browser session ended' : 'browser session close failed' });
      }
      return respond(res, 503, { error: 'screenshot unavailable' });
    }
    touchSession(session);
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    return res.end(bytes);
  }
  if (operation === 'action' && req.method === 'POST') {
    const { action } = data;
    if (action === 'click' && Number.isFinite(data.x) && Number.isFinite(data.y) && data.x >= 0 && data.x <= 1280 && data.y >= 0 && data.y <= 800) await session.page.mouse.click(data.x, data.y);
    else if (action === 'drag' && [data.x, data.y, data.endX, data.endY].every(Number.isFinite) && data.x >= 0 && data.x <= 1280 && data.endX >= 0 && data.endX <= 1280 && data.y >= 0 && data.y <= 800 && data.endY >= 0 && data.endY <= 800) {
      await session.page.mouse.move(data.x, data.y);
      await session.page.mouse.down();
      try { await session.page.mouse.move(data.endX, data.endY, { steps: 20 }); }
      finally { await session.page.mouse.up(); }
    }
    else if (action === 'scroll' && Number.isFinite(data.deltaY) && Math.abs(data.deltaY) <= 1500) await session.page.mouse.wheel(0, data.deltaY);
    else if (action === 'text' && typeof data.text === 'string' && data.text.length <= 512) await session.page.keyboard.insertText(data.text);
    else if (action === 'key' && ['Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(data.key)) await session.page.keyboard.press(data.key);
    else return respond(res, 400, { error: 'invalid action' });
    touchSession(session);
    return respond(res, 200, { ok: true });
  }
  if (operation === 'finish' && req.method === 'POST') {
    const connected = await editorConnected(session.page);
    const closed = await closeLoginSession(accountId, session, connected ? 'connected' : 'login_required');
    return respond(res, closed ? 200 : 503, { closed, status: connected ? 'connected' : 'login_required', session_id: session.sessionId });
  }
  return respond(res, 405, { error: 'method not allowed' });
}

async function approvedAssets(job) {
  if (!Array.isArray(job.assets) || job.assets.length !== 4) throw new Error('article requires four ordered images');
  const root = await fs.realpath(path.join(dataDir, 'assets'));
  const images = [];
  for (const item of job.assets) {
    if (!item || typeof item.path !== 'string') throw new Error('invalid image');
    const image = await fs.realpath(item.path);
    if (!image.startsWith(root + path.sep) || !(await fs.stat(image)).isFile()) throw new Error('image outside asset directory');
    const digest = createHash('sha256').update(await fs.readFile(image)).digest('hex');
    if (!/^[a-f0-9]{64}$/.test(item.sha256 || '') || digest !== item.sha256) throw new Error('image changed since approval');
    images.push(image);
  }
  return images;
}

async function executeJob(job) {
  const accountId = String(job.account_id);
  let session;
  let risk = false;
  let clicked = false;
  let after = null;
  let ownsBusy = false;
  let outcome = 'failed';
  let outcomeError = '发布准备失败，请检查素材、账号及平台页面';
  let outcomeDetails = {};
  try {
    if (busy.has(accountId) || busy.size >= maxBrowserSessions) throw new Error('browser capacity reached');
    busy.add(accountId);
    ownsBusy = true;
    claimInFlight = false;
    const paragraphs = Array.isArray(job.body) ? job.body : String(job.body || '').split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
    if (typeof job.title !== 'string' || !job.title.trim() || paragraphs.length !== 4 || paragraphs.some(p => typeof p !== 'string' || !p.trim())) throw new Error('article requires a title and four paragraphs');
    const escapedParagraphs = paragraphs.map(text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'));
    const images = await approvedAssets(job);
    session = await openBrowser(job.user_id, accountId);
    let page = session.page;
    const api = {
      useOrCreateTaskSpace: async () => ({ id: accountId }),
      openOrReuseTab: async url => { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }); return page.url(); },
      pageInfo: async () => ({ url: page.url(), title: await page.title() }),
      waitForElement: async (selector, opts = {}) => page.waitForSelector(selector, { state: 'attached', timeout: (opts.timeout || 10) * 1000 }),
      js: async code => page.evaluate(code),
      click: async (selector, opts = {}) => page.locator(selector).first().click({ timeout: (opts.timeout || 15) * 1000 }),
      wait: async seconds => delay(seconds * 1000),
      uploadFile: async (selector, file) => page.setInputFiles(selector, file),
      pressKey: async key => page.keyboard.press(key),
      typeText: async text => page.keyboard.insertText(text),
      taskSpace: async () => ({
        tabs: async () => [{ url: page.url(), label: 'editor' }],
        page: () => ({
          hover: async selector => page.locator(selector).hover(),
          fill: async (selector, value) => page.locator(selector).fill(value),
          evaluate: async (fn, arg) => page.evaluate(fn, arg),
          mouse: { click: async (x, y) => page.mouse.click(x, y) },
          url: async () => page.url(), title: async () => page.title(),
        }),
      }),
      cliLog: message => {
        if (message.startsWith('EXECUTE_PUBLISH_CLICKED ')) clicked = true;
        if (message.startsWith('EXECUTE_PUBLISH_AFTER ')) {
          try { after = JSON.parse(message.slice('EXECUTE_PUBLISH_AFTER '.length)); } catch { /* treated as unknown */ }
        }
      },
      beforePublish: async () => { risk = true; await state(job, 'submitting'); },
    };
    const manifest = JSON.parse(await fs.readFile(path.join(base, 'atomic', 'steps.json'), 'utf8'));
    const prelude = await fs.readFile(path.join(base, 'atomic', 'prelude.js'), 'utf8');
    const parts = [ `const A = ${JSON.stringify({ title: job.title, paras: escapedParagraphs, image_files: images })};`, 'const task = await useOrCreateTaskSpace();', prelude ];
    for (const step of manifest.steps) {
      if (step.id === 'f4_close_task_space') continue;
      if (step.id === 'f3b_click_publish') parts.push('await beforePublish();');
      parts.push(`{\n${await fs.readFile(path.join(base, 'atomic', 'steps', step.file), 'utf8')}\n}`);
    }
    const run = new Function(...Object.keys(api), `return (async () => {\n${parts.join('\n')}\n})();`);
    await run(...Object.values(api));
    if (!clicked || !after?.publish_confirmed || !/^https:\/\/baijiahao\.baidu\.com\//.test(after.url || '')) throw new Error('publish outcome not confirmed');
    outcome = 'confirmed';
    outcomeError = '';
    outcomeDetails = { url: after.url, publish_confirmed: true, clicked: true, evidence: after.successUrl ? 'success_url' : 'success_text' };
  } catch (error) {
    const message = String(error?.message || '');
    outcome = risk ? 'unknown' : /login required/i.test(message) ? 'needs_login' : 'failed';
    outcomeError = risk ? '发布结果待核实，禁止重复提交'
      : outcome === 'needs_login' ? '需要重新登录百家号'
      : /four ordered images/i.test(message) ? '当前百家号模板需要按顺序选择四张图片'
      : /four paragraphs/i.test(message) ? '当前百家号模板需要标题和四段正文'
      : '发布准备失败，请检查素材、账号及平台页面';
  } finally {
    let closed = !session;
    if (session) {
      try { await session.context.close(); closed = true; } catch { closed = false; }
    }
    outcomeDetails.browser_closed = closed;
    try { await state(job, outcome, { error: outcomeError, details: outcomeDetails }); }
    catch { console.error('Worker could not report job state'); }
    if (closed && ownsBusy) busy.delete(accountId);
  }
}

http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && new URL(req.url, 'http://worker').pathname === '/healthz') {
      return respond(res, 200, { ok: true, publish_enabled: publishEnabled, sessions: sessions.size, busy_accounts: busy.size });
    }
    if (!authorized(req)) return respond(res, 401, { error: 'unauthorized' });
    const match = /^\/sessions\/([a-zA-Z0-9_-]+)\/(start|screenshot|action|finish)$/.exec(new URL(req.url, 'http://worker').pathname);
    if (!match) return respond(res, 404, { error: 'not found' });
    await sessionRequest(req, res, match[1], match[2]);
  } catch { if (!res.headersSent) respond(res, 500, { error: 'browser operation failed' }); else res.end(); }
}).listen(port, listenHost, () => console.log(`Browser worker listening on ${listenHost}:${port}`));

while (true) {
  try {
    await flushClosedNotifications();
    if (!publishEnabled) {
      await delay(3000);
      continue;
    }
    if (busy.size >= maxBrowserSessions) {
      await delay(1000);
      continue;
    }
    claimInFlight = true;
    let result;
    try { result = await requestBackend('/internal/worker/claim', {}); }
    catch (error) { claimInFlight = false; throw error; }
    if (result.job) {
      await executeJob(result.job);
      claimInFlight = false;
    }
    else {
      claimInFlight = false;
      await delay(3000);
    }
  } catch { await delay(5000); }
}
