'use strict';

const byId = id => document.getElementById(id);
const tabs = byId('tabs');
const address = byId('address');
const panel = byId('panel');
const panelContent = byId('panel-content');
const toast = byId('toast');
if (window.browser?.platform === 'win32') document.documentElement.classList.add('windows');
let browserState = { tabs: [], activeId: null, bookmarks: [], history: [] };
let panelName = null;
let toastTimer;
let lastError = '';

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}
function notice(message) {
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4000);
}
async function command(name, payload) {
  try {
    if (!window.browser) throw new Error('浏览器服务不可用');
    const result = await window.browser.command(name, payload);
    if (result?.ok === false) throw new Error(result.message || '操作未完成');
    return result;
  } catch (error) { notice(error?.message || '操作未完成'); return null; }
}
function current() { return browserState.tabs.find(tab => tab.id === browserState.activeId); }
function isNewTab(url) { return !url || url === 'about:blank' || url.startsWith('app://') || url.startsWith('file:'); }
function renderTabs() {
  tabs.replaceChildren();
  for (const tab of browserState.tabs) {
    const item = document.createElement('div');
    item.className = `tab${tab.loading ? ' loading' : ''}`;
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', String(tab.id === browserState.activeId));
    item.setAttribute('tabindex', tab.id === browserState.activeId ? '0' : '-1');
    item.title = tab.title || tab.url || '新标签页';
    const tabIcon = document.createElement('span');
    tabIcon.className = 'tab-icon';
    if (typeof tab.favicon === 'string' && /^data:image\/(png|jpeg|webp|gif|x-icon);base64,/i.test(tab.favicon)) {
      const image = document.createElement('img'); image.src = tab.favicon; image.alt = ''; tabIcon.appendChild(image);
    } else tabIcon.appendChild(icon('globe'));
    const title = document.createElement('span'); title.className = 'tab-title'; title.textContent = tab.title || '新标签页';
    const close = document.createElement('button'); close.type = 'button'; close.className = 'tool tab-close';
    close.title = '关闭标签页'; close.setAttribute('aria-label', `关闭 ${tab.title || '新标签页'}`); close.appendChild(icon('close'));
    close.addEventListener('click', event => { event.stopPropagation(); void command('close-tab', { id: tab.id }); });
    item.addEventListener('click', () => void command('activate-tab', { id: tab.id }));
    item.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void command('activate-tab', { id: tab.id }); } });
    item.append(tabIcon, title, close); tabs.appendChild(item);
  }
}
function updateControls() {
  const tab = current();
  byId('back').disabled = !tab?.canGoBack;
  byId('forward').disabled = !tab?.canGoForward;
  const reload = byId('reload');
  reload.title = tab?.loading ? '停止加载' : '刷新';
  reload.setAttribute('aria-label', reload.title);
  reload.replaceChildren(icon(tab?.loading ? 'close' : 'refresh'));
  if (document.activeElement !== address) address.value = isNewTab(tab?.url) ? '' : tab.url;
  const starred = Boolean(tab?.url && browserState.bookmarks.some(item => item.url === tab.url));
  const star = byId('star'); star.classList.toggle('active', starred); star.disabled = !tab || isNewTab(tab.url);
  star.title = starred ? '取消收藏' : '收藏此页'; star.setAttribute('aria-label', star.title);
  document.title = tab?.title ? `${tab.title} - 展会云` : '展会云';
}
function openPanel(name) {
  if (name === panelName) name = null;
  void command('show-panel', { name }).then(result => {
    if (!result) return;
    panelName = name; panel.hidden = !name;
    if (name) renderPanel();
  });
}
function menuItem(iconName, label, action) {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'menu-item';
  button.append(icon(iconName), document.createTextNode(label)); button.addEventListener('click', action);
  return button;
}
function renderPanel() {
  byId('panel-title').textContent = panelName === 'history' ? '浏览记录' : panelName === 'bookmarks' ? '收藏夹' : '菜单';
  byId('panel-subtitle').textContent = panelName === 'history' ? '保存在这台电脑上' : panelName === 'bookmarks' ? '收藏的网站' : '';
  byId('clear-history').hidden = panelName !== 'history' || !browserState.history.length;
  panelContent.replaceChildren();
  if (panelName === 'menu') {
    const menu = document.createElement('div'); menu.className = 'menu-list';
    menu.append(menuItem('plus', '新建标签页', () => { openPanel(null); void command('new-tab'); }),
      menuItem('history', '浏览记录', () => openPanel('history')),
      menuItem('bookmark', '收藏夹', () => openPanel('bookmarks')));
    panelContent.appendChild(menu); return;
  }
  const items = panelName === 'history' ? browserState.history : browserState.bookmarks;
  if (!items.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = panelName === 'history' ? '暂无浏览记录' : '暂无收藏'; panelContent.appendChild(empty); return; }
  for (const entry of items) {
    const row = document.createElement('div'); row.className = 'entry';
    const entryIcon = document.createElement('span'); entryIcon.className = 'entry-icon'; entryIcon.appendChild(icon(panelName === 'history' ? 'history' : 'bookmark'));
    const link = document.createElement('button'); link.type = 'button'; link.className = 'entry-link';
    const title = document.createElement('strong'); title.textContent = entry.title || entry.url;
    const url = document.createElement('span'); url.textContent = entry.url;
    link.append(title, url); link.addEventListener('click', () => { openPanel(null); void command('navigate', { value: entry.url }); });
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'tool';
    remove.title = panelName === 'history' ? '删除记录' : '移除收藏'; remove.setAttribute('aria-label', remove.title); remove.appendChild(icon('trash'));
    remove.addEventListener('click', () => void command(panelName === 'history' ? 'remove-history' : 'remove-bookmark', { id: entry.id }));
    row.append(entryIcon, link);
    if (panelName === 'history' && entry.visited_at) {
      const time = document.createElement('span'); time.className = 'entry-time';
      const value = new Date(entry.visited_at); time.textContent = Number.isNaN(value.valueOf()) ? '' : value.toLocaleString('zh-CN'); row.appendChild(time);
    }
    row.appendChild(remove); panelContent.appendChild(row);
  }
}
function update(state) {
  if (!state || !Array.isArray(state.tabs)) return;
  browserState = { ...browserState, ...state, bookmarks: Array.isArray(state.bookmarks) ? state.bookmarks : [], history: Array.isArray(state.history) ? state.history : [] };
  const error = current()?.error || '';
  if (error && error !== lastError) notice(error);
  lastError = error;
  renderTabs(); updateControls(); if (panelName) renderPanel();
}

byId('new-tab').addEventListener('click', () => void command('new-tab'));
byId('back').addEventListener('click', () => void command('back'));
byId('forward').addEventListener('click', () => void command('forward'));
byId('reload').addEventListener('click', () => void command(current()?.loading ? 'stop' : 'reload'));
byId('home').addEventListener('click', () => void command('navigate', { value: 'app://newtab' }));
byId('star').addEventListener('click', () => void command('toggle-bookmark'));
byId('history-button').addEventListener('click', () => openPanel('history'));
byId('bookmarks-button').addEventListener('click', () => openPanel('bookmarks'));
byId('menu-button').addEventListener('click', () => openPanel('menu'));
byId('close-panel').addEventListener('click', () => openPanel(null));
byId('clear-history').addEventListener('click', () => { if (window.confirm('确定清除本机浏览记录吗？')) void command('clear-history'); });
byId('address-form').addEventListener('submit', event => { event.preventDefault(); const value = address.value.trim(); if (value) { if (panelName) openPanel(null); void command('navigate', { value }); address.blur(); } });
address.addEventListener('focus', () => address.select());
address.addEventListener('blur', () => updateControls());
window.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') { event.preventDefault(); address.focus(); }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 't') { event.preventDefault(); void command('new-tab'); }
  if (event.key === 'Escape' && panelName) openPanel(null);
});
if (window.browser) { window.browser.onState(update); void window.browser.getState().then(update).catch(() => notice('浏览器未能启动')); }
else notice('浏览器未能启动');
