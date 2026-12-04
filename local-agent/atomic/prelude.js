// 百家号原子步骤共享辅助
//
// 这一段会被拼在每个原子步骤脚本的开头，因此 steps/*.js 里可以直接使用
// 下面定义的常量与函数。内容与原 ego_runner.py build_browser_script()
// 内部的辅助定义完全一致，只是从一次性脚本里提取出来复用。

const PAGE_URL = 'https://baijiahao.baidu.com/builder/rc/edit?type=news&is_from_cms=1';
const TITLE_CANDIDATES_SELECTOR = '[contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"][class*="FeEditorApp-"][class*="-editor"]';
const TITLE_SELECTOR = '[data-ego-bjh-title="1"]';
const TITLE_SELECTOR_JSON = JSON.stringify(TITLE_SELECTOR);

// ego-browser 的 js() 注入是页面级变量，不会随页面导航保留：prelude 在
// a2_open_publish_page 打开发布页之前执行，导航之后页面级辅助会全部消失，
// 随后所有 window.__egoVisible(x) / .filter(window.__egoVisible) 都会抛
// TypeError（批量并发准备时表现为多篇文章同时停在 c3_upload_image_1）。
// 因此注入改成带版本号的自愈流程：probe → 必要时补注入 → 再 probe。
// 任何在导航之后使用注入辅助的入口（prelude 函数与原子步骤）都必须先
// await bjhEnsure()，否则本问题会复发。
const BAIJIAHAO_PAGE_HELPERS = String.raw`
(() => {
  window.__egoVisible = (el) => {
    const s = getComputedStyle(el), r = el.getBoundingClientRect();
    return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' && r.width > 0 && r.height > 0;
  };
})()`;

const BAIJIAHAO_HELPERS_VERSION = 'bjh-2026-09-14.1';
const bjhEnsure = async () => {
  const probe = `(() => typeof window.__egoVisible === 'function' && window.__EGO_BJH_HELPERS_VERSION === ${JSON.stringify(BAIJIAHAO_HELPERS_VERSION)})()`;
  if (await js(probe)) return true;
  await js(BAIJIAHAO_PAGE_HELPERS + '; window.__EGO_BJH_HELPERS_VERSION = ' + JSON.stringify(BAIJIAHAO_HELPERS_VERSION) + ';');
  if (!(await js(probe))) throw new Error('百家号页面辅助函数注入失败：window.__egoVisible 不可用（页面未加载完成或注入被导航清除）');
  return true;
};

await bjhEnsure();

const state = async () => await js(String.raw`
(() => {
  const iframe = document.querySelector('#ueditor_0');
  let html = '';
  try { html = iframe?.contentWindow?.editor?.getContent?.() || ''; } catch (_) {}
  const body = (document.body?.innerText || '').replace(/\s+/g, ' ');
  return {
    html,
    imgs: (html.match(/<img\b/gi) || []).length,
    textLen: html.replace(/<[^>]+>/g, '').length,
    buttons: [...document.querySelectorAll('button')]
      .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
      .map(el => (el.innerText || '').trim()).filter(Boolean).slice(0, 40),
    body: body.slice(0, 400)
  };
})()`);

const checkpoint = async (name, extra = {}) =>
  cliLog('CHECKPOINT ' + JSON.stringify({ name, ...(await state()), ...extra }));

const bjhLocateTitle = async () => {
  await bjhEnsure();
  for (let attempt = 0; attempt < 50; attempt++) {
  const found = await js(`(() => {
    const all = [...document.querySelectorAll(${JSON.stringify(TITLE_CANDIDATES_SELECTOR)})];
    all.forEach(el => el.removeAttribute('data-ego-bjh-title'));
    const visible = all.filter(window.__egoVisible);
    const named = visible.filter(el => /标题/.test([el.getAttribute('aria-label'), el.getAttribute('data-placeholder'), el.getAttribute('placeholder')].join(' ')));
    const candidates = named.length ? named : visible;
    if (candidates.length !== 1) return {count:candidates.length};
    candidates[0].setAttribute('data-ego-bjh-title','1');
    return {count:1};
  })()`);
  if (found?.count === 1) return;
  if (found?.count > 1) throw new Error('标题编辑器定位不唯一；停止准备，避免输入到错误字段');
  await wait(0.2);
  }
  throw new Error('标题编辑器等待10秒仍不可见；停止准备，避免输入到错误字段');
};

const readTitle = async () => {
  await bjhLocateTitle();
  return await js(String.raw`(() => (document.querySelector(${TITLE_SELECTOR_JSON})?.innerText || '').trim())()`);
};

const readBodySources = async () => await js(String.raw`
(() => {
  const e = document.querySelector('#ueditor_0')?.contentWindow?.editor;
  const holder = document.createElement('div');
  holder.innerHTML = e?.getContent?.() || '';
  return [...holder.querySelectorAll('img')].map(img => img.src || img.getAttribute('src') || '');
})()`);

// Check the prepared text and image order without logging article content.
const requirePreparedBody = async () => {
  const result = await js(`(() => {
    const editor = document.querySelector('#ueditor_0')?.contentWindow?.editor;
    if (!editor || typeof editor.getContent !== 'function') return false;
    const holder = document.createElement('div');
    holder.innerHTML = editor.getContent();
    const expected = ${JSON.stringify(A.paras)}.map(value => {
      const node = document.createElement('div');
      node.innerHTML = value;
      return (node.textContent || '').replace(/\\s/g, '');
    });
    const parts = [''];
    let images = 0;
    let valid = true;
    const visit = node => {
      if (node.nodeType === Node.TEXT_NODE) parts[parts.length - 1] += node.nodeValue || '';
      else if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'IMG') {
        if (!node.getAttribute('src')) valid = false;
        images++;
        parts.push('');
      } else for (const child of node.childNodes) visit(child);
    };
    visit(holder);
    const wanted = [expected[0], '', expected[1], expected[2], expected[3]];
    return valid && images === 4 && parts.length === wanted.length &&
      parts.every((part, index) => part.replace(/\\s/g, '') === wanted[index]);
  })()`);
  if (result !== true) throw new Error('正文或图片顺序未核对通过，请重新准备');
};

const insert = async (text) => {
  const textJson = JSON.stringify(text);
  await js(String.raw`
(() => {
  const e = document.querySelector('#ueditor_0')?.contentWindow?.editor;
  if (!e) throw new Error('editor iframe not ready');
  e.focus();
  e.execCommand('insertHTML', '<p>' + ${textJson} + '</p>');
})()`);
};

const waitImages = async (min) => {
  const start = Date.now();
  while (Date.now() - start < 90000) {
    const s = await state();
    if (s.imgs >= min) return s;
    await wait(1);
  }
  throw new Error('editor images below ' + min);
};

const upload = async (file, min) => {
  await bjhEnsure();
  let mediaUploaded = false;
  for (let inputAttempt = 0; inputAttempt < 10; inputAttempt++) {
    try {
      await click('.edui-for-insertimage', { label: 'open image uploader' });
      await waitForElement('input[name="media"]', { timeout: 5 });
      const beforeUploadId = await js(String.raw`
(() => {
  const m = [...document.querySelectorAll('.cheetah-modal-wrap')].find(x => window.__egoVisible(x));
  return m?.querySelector('.image-wrapper[data-id]')?.getAttribute('data-id') || '';
})()`);
      await uploadFile('input[name="media"]', file);
      const previewStart = Date.now();
      while (Date.now() - previewStart < 30000) {
        const preview = await js(String.raw`
(() => {
  const m = [...document.querySelectorAll('.cheetah-modal-wrap')].find(x => window.__egoVisible(x));
  const currentUploadId = m?.querySelector('.image-wrapper[data-id]')?.getAttribute('data-id') || '';
  return { currentUploadId, done: /[1-9]\d*张上传成功/.test(m?.innerText || '') };
})()`);
        if (preview.done && preview.currentUploadId && preview.currentUploadId !== beforeUploadId) { mediaUploaded = true; break; }
        await wait(1);
      }
      if (mediaUploaded) break;
    } catch (error) {
      if (inputAttempt === 9) throw error;
      await wait(1);
    }
  }
  if (!mediaUploaded) throw new Error('media input unavailable');
  const uploaded = await js(String.raw`
(() => {
  const m = [...document.querySelectorAll('.cheetah-modal-wrap')].find(x => window.__egoVisible(x));
  return /[1-9]\d*张上传成功/.test(m?.innerText || '');
})()`);
  if (!uploaded) throw new Error('upload success text not found');
  const uploadConfirmed = await js(String.raw`
(() => {
  const m = [...document.querySelectorAll('.cheetah-modal-wrap')].find(x => window.__egoVisible(x));
  const b = [...(m?.querySelectorAll('button') || [])].find(x => (x.innerText || '').trim() === '确认');
  if (!b) return false;
  b.click();
  return true;
})()`);
  if (!uploadConfirmed) throw new Error('upload confirm button not found');
  return await waitImages(min);
};

// Dispatching a checkbox click is not a proof of its final state. Fail closed
// for missing/ambiguous controls; auto-video and podcast are separate features.
const readAutomaticContentOptions = async () => {
  await bjhEnsure();
  return await js(String.raw`
(() => {
  const options = ['自动生成视频', '自动生成播客'].map(name => {
    const isBox = el => el.tagName === 'INPUT' || el.getAttribute('role') === 'checkbox';
    const candidates = [...document.querySelectorAll('label,div,span,[role="checkbox"]')]
      .filter(el => window.__egoVisible(el) && (el.innerText || '').trim().startsWith(name)
        && (isBox(el) || el.querySelector('input[type="checkbox"], [role="checkbox"]')));
    const hosts = candidates.filter(el => !candidates.some(other => other !== el && el.contains(other)));
    if (hosts.length !== 1) return { name, known: false, checked: null };
    const box = isBox(hosts[0]) ? hosts[0] : hosts[0].querySelector('input[type="checkbox"], [role="checkbox"]');
    const aria = box?.getAttribute('aria-checked');
    const checked = typeof box?.checked === 'boolean' ? box.checked
      : aria === 'true' ? true : aria === 'false' ? false : null;
    return { name, known: checked !== null, checked };
  });
  return { ready: options.every(option => option.known && option.checked === false), options };
})()`);
};

const requireAutomaticContentOff = async () => {
  const state = await readAutomaticContentOptions();
  cliLog('AUTOMATIC_CONTENT_OPTIONS ' + JSON.stringify(state));
  if (!state?.ready) throw new Error('AUTOMATIC_CONTENT_OPTIONS_UNVERIFIED：自动视频或播客未确认关闭；禁止发布');
  return state;
};

const toggleOptionOff = async (name) => {
  await bjhEnsure();
  const nameJson = JSON.stringify(name);
  const marked = await js(String.raw`
(() => {
  const name = ${nameJson};
  const isBox = (el) => el.tagName === 'INPUT' || el.getAttribute('role') === 'checkbox';
  const candidates = [...document.querySelectorAll('label,div,span,[role="checkbox"]')]
    .filter(el => window.__egoVisible(el) && (el.innerText || '').trim().startsWith(name) &&
      (isBox(el) || el.querySelector('input[type="checkbox"], [role="checkbox"]')));
  const host = candidates.find(el => !candidates.some(o => o !== el && el.contains(o)));
  if (!host) return false;
  const box = isBox(host) ? host : host.querySelector('input[type="checkbox"], [role="checkbox"]');
  if (!box || !(box.checked === true || box.getAttribute('aria-checked') === 'true')) return false;
  if (box.disabled === true) throw new Error('OPTION_CONTROL_DISABLED：不能更改平台锁定的选项');
  const target = box.closest('label') || box.closest('.cheetah-checkbox') || box;
  target.setAttribute('data-ego-real-click', '1');
  return true;
})()`);
  if (!marked) return false;
  try {
    if (typeof taskSpace === 'function') {
      await clickCoverTarget('[data-ego-real-click="1"]', 'turn off ' + name);
    } else {
      await click('[data-ego-real-click="1"]', { label: 'turn off ' + name, timeout: 6 });
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      const off = await js(String.raw`
(() => {
  const target = document.querySelector('[data-ego-real-click="1"]');
  const box = target?.tagName === 'INPUT' ? target : target?.querySelector('input[type="checkbox"], [role="checkbox"]') || target;
  return box?.checked === false || box?.getAttribute('aria-checked') === 'false';
})()`);
      if (off) return true;
      await wait(0.15);
    }
    return false;
  } catch (error) {
    return false;
  } finally {
    await js(String.raw`(() => { const el = document.querySelector('[data-ego-real-click="1"]'); if (el) el.removeAttribute('data-ego-real-click'); })()`);
  }
};

const toggleOptionOn = async (name) => {
  await bjhEnsure();
  const nameJson = JSON.stringify(name);
  const marked = await js(String.raw`
(() => {
  const name = ${nameJson};
  const isBox = (el) => el.tagName === 'INPUT' || el.getAttribute('role') === 'checkbox';
  const candidates = [...document.querySelectorAll('label,div,span,[role="checkbox"]')]
    .filter(el => window.__egoVisible(el) && (el.innerText || '').trim().startsWith(name) &&
      (isBox(el) || el.querySelector('input[type="checkbox"], [role="checkbox"]')));
  const host = candidates.find(el => !candidates.some(o => o !== el && el.contains(o)));
  if (!host) return false;
  const box = isBox(host) ? host : host.querySelector('input[type="checkbox"], [role="checkbox"]');
  if (!box || box.checked === true || box.getAttribute('aria-checked') === 'true') return false;
  host.setAttribute('data-ego-real-click', '1');
  return true;
})()`);
  if (!marked) return false;
  try {
    await click('[data-ego-real-click="1"]', { label: 'turn on ' + name, timeout: 6 });
    return true;
  } catch (error) {
    return false;
  } finally {
    await js(String.raw`(() => { const el = document.querySelector('[data-ego-real-click="1"]'); if (el) el.removeAttribute('data-ego-real-click'); })()`);
  }
};

const coverModalOpen = async () => {
  await bjhEnsure();
  return await js(String.raw`
(() => [...document.querySelectorAll('.cheetah-modal-wrap')].some(x => window.__egoVisible(x) && x.querySelector('[class*="imgWrapper"]')))()`);
};

// Match the bound editor rather than an unrelated active tab in the same space.
const bjhPageHandle = async () => {
  const space = await taskSpace(task.id);
  const tabs = await space.tabs();
  const editors = tabs.filter(tab => /^https:\/\/baijiahao\.baidu\.com\/builder\/rc\/edit(?:[?#]|$)/.test(tab.url || ''));
  if (editors.length !== 1) throw new Error('百家号编辑标签页不唯一；停止，避免点错页面');
  return editors[0].label ? space.page(editors[0].label) : space.adopt(editors[0].page);
};

// Cover dialogs animate and reflow on scroll. Resolve the bound page, settle
// geometry, then hit-test a real pointer target. Never repeat a commit click.
const clickCoverTarget = async (selector, label) => {
  const page = await bjhPageHandle();
  await page.hover(selector, { label });
  const deadline = Date.now() + 5000;
  let previous = null;
  while (Date.now() < deadline) {
    const point = await page.evaluate(selector => {
      const targets = [...document.querySelectorAll(selector)].filter(el => {
        const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      });
      if (targets.length !== 1 || targets[0].disabled) return null;
      const el = targets[0], r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const top = document.elementFromPoint(x, y);
      return { x, y, width: r.width, height: r.height, hit: !!top && (top === el || el.contains(top)) };
    }, selector);
    if (point?.hit && previous && Math.abs(point.x - previous.x) < 1 && Math.abs(point.y - previous.y) < 1
        && Math.abs(point.width - previous.width) < 1 && Math.abs(point.height - previous.height) < 1) {
      await page.mouse.click(point.x, point.y, { label });
      return true;
    }
    previous = point?.hit ? point : null;
    await wait(0.15);
  }
  throw new Error('COVER_POINTER_BLOCKED：封面目标不稳定、被遮挡或不可操作；未点击');
};

const clickCoverConfirm = async (want) => {
  await bjhEnsure();
  const wantJson = JSON.stringify(want);
  const result = await js(String.raw`
(() => {
  const norm = (s) => String(s || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().replace(/\uff08/g, '(').replace(/\uff09/g, ')');
  const want = ${wantJson};
  const buttons = [...document.querySelectorAll('.cheetah-modal-wrap button')].filter(x => window.__egoVisible(x));
  const texts = buttons.map(x => norm(x.innerText));
  const targets = buttons.filter(x => {
    const text = norm(x.innerText);
    if (!text.startsWith('确定')) return false;
    const count = (text.match(/\((\d+)\)/) || [])[1] || '';
    if (want === 'any') return true;
    if (want == null) return count === '';
    return count === String(want);
  });
  if (targets.length !== 1 || targets[0].disabled) return { marked: false, buttons: texts };
  targets[0].setAttribute('data-ego-cover-confirm', '1');
  return { marked: true, buttons: texts };
})()`);
  cliLog('COVER_CONFIRM ' + JSON.stringify({ want: want, marked: result && result.marked, buttons: result && result.buttons }));
  if (!result || !result.marked) return false;
  let clicked = false;
  try {
    await clickCoverTarget('[data-ego-cover-confirm="1"]', 'confirm cover selection');
    clicked = true;
  } catch (_) {
    clicked = false;
  } finally {
    await js(String.raw`(() => { const el = document.querySelector('[data-ego-cover-confirm="1"]'); if (el) el.removeAttribute('data-ego-cover-confirm'); })()`);
  }
  return clicked;
};

// A checked thumbnail is selected; "selectedItem" is only cropper focus.
// Switching focus before the canvas + debounced crop callback settles discards
// that cover's crop data. Wait for a rendered canvas and a stable draw first.
const waitFocusedCoverCrop = async () => {
  const page = await bjhPageHandle(), deadline = Date.now() + 30000;
  let previous = '', stableSince = 0;
  while (Date.now() < deadline) {
    const drawing = await page.evaluate(() => {
      const modal = [...document.querySelectorAll('.cheetah-modal-wrap')].find(e => e.getBoundingClientRect().height > 0 && e.querySelector('[class*="imgWrapper"]'));
      const focus = modal?.querySelector('[class*="imgWrapper"][class*="selectedItem"] img');
      const canvas = modal?.querySelector('canvas[class*="imgCanvas"]');
      if (!focus || !canvas || !canvas.width || !canvas.height) return '';
      try {
        const context = canvas.getContext('2d');
        const sample = context.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data;
        return sample[3] ? focus.src + ':' + canvas.width + ':' + canvas.height + ':' + [...sample].join(',') : '';
      } catch (_) { throw new Error('COVER_CROP_UNREADABLE：平台裁剪画布不可读取；未确认封面'); }
    });
    if (drawing && drawing === previous) {
      if (Date.now() - stableSince >= 1200) return true;
    } else { previous = drawing; stableSince = Date.now(); }
    await wait(0.2);
  }
  throw new Error('COVER_CROP_NOT_READY：平台未完成当前图片裁剪；未确认封面');
};

// Read only the bound modal's actual selected scene sources and focused crop.
const readCoverPickerState = async () => {
  await bjhEnsure();
  return await js(String.raw`(() => {
    const modals = [...document.querySelectorAll('.cheetah-modal-wrap')].filter(x => window.__egoVisible(x) && x.querySelector('[class*="imgWrapper"]'));
    if (modals.length !== 1) return {valid:false,focus:-1};
    const modal=modals[0], wraps=[...modal.querySelectorAll('[class*="imgWrapper"]')];
    const holder=document.createElement('div');holder.innerHTML=document.querySelector('#ueditor_0')?.contentWindow?.editor?.getContent?.() || '';
    const sources=[...holder.querySelectorAll('img')].map(i=>i.src);
    const selected=wraps.filter(w=>w.closest('[class*="imgItem"]')?.querySelector('[class*="checkbox"][class*="selected"]')).map(w=>w.querySelector('img')?.src);
    const expected=[sources[0],sources[2],sources[3]], focus=wraps.find(w=>w.className.includes('selectedItem'))?.querySelector('img')?.src;
    const buttons=[...modal.querySelectorAll('button')].filter(window.__egoVisible);
    const confirm=buttons.find(b=>/^确定\s*[（(]3[）)]$/.test(b.innerText.trim()));
    return {valid:sources.length===4 && selected.length===3 && new Set(selected).size===3 && expected.every(src=>selected.includes(src)) && !!confirm && !confirm.disabled,
            focus:sources.indexOf(focus),count:selected.length};
  })()`);
};

// The platform can guide confirmation to the next missing crop. This is a
// preparation wizard, not a publish retry. Only a different bound scene focus
// authorizes another crop confirmation; no progress means stop after one click.
const completeCoverCrops = async () => {
  const applied = new Set();
  for (let phase=0; phase<3; phase++) {
    const picker=await readCoverPickerState();
    if (!picker.valid || ![0,2,3].includes(picker.focus) || applied.has(picker.focus))
      throw new Error('COVER_CROP_PROGRESS_UNKNOWN：封面选图或下一裁剪阶段不可确认；未重复点击');
    await waitFocusedCoverCrop();
    if (!(await clickCoverConfirm(3))) throw new Error('COVER_CONFIRM_UNAVAILABLE：三图裁剪确认按钮不可操作');
    applied.add(picker.focus);
    cliLog('COVER_CROP_APPLIED ' + JSON.stringify({phase:phase+1,scene_index:picker.focus}));
    const deadline=Date.now()+10000;
    let next=null;
    while(Date.now()<deadline) {
      const ready=await readCoverReadiness();
      if(ready.ready) return ready;
      if(ready.blocker==='COVER_DIALOG_OPEN') {
        next=await readCoverPickerState();
        if(next.valid && [0,2,3].includes(next.focus) && !applied.has(next.focus)) break;
      }
      await wait(0.2);
    }
    if(!next?.valid || applied.has(next.focus))
      throw new Error('COVER_CROP_PROGRESS_UNKNOWN：确认后没有可核验的新裁剪阶段；禁止重复确认或发布');
  }
  throw new Error('COVER_CROP_PROGRESS_UNKNOWN：三张封面裁剪后未完成入槽；禁止重复确认或发布');
};

// Selected body images are not committed covers. Read the visible cover slots,
// completed image loads, and modal state before allowing any publish operation.
const readCoverReadiness = async () => {
  await bjhEnsure();
  return await js(String.raw`
(() => {
  const visible = el => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  };
  const dialogs = [...document.querySelectorAll('.cheetah-modal-wrap, [role="dialog"]')].filter(visible);
  const lists = [...document.querySelectorAll('[class*="-three"]')].filter(visible);
  const slots = lists.flatMap(list => [...list.children]).filter(visible);
  const loaded = slots.filter(slot => {
    const img = slot.querySelector('img');
    return img && /^https?:\/\//.test(img.src || '') && img.complete === true && img.naturalWidth > 0;
  });
  const blocker = dialogs.length ? 'COVER_DIALOG_OPEN'
    : lists.length !== 1 || slots.length !== 3 || loaded.length !== 3 ? 'COVER_INCOMPLETE' : '';
  const image_states = slots.map(slot => {
    const img = slot.querySelector('img');
    return !img ? 'missing' : !/^https?:\/\//.test(img.src || '') ? 'unknown_source'
      : !img.complete ? 'loading' : img.naturalWidth > 0 ? 'loaded' : 'load_failed';
  });
  return { ready: !blocker, blocker, modal_count: dialogs.length, cover_count: slots.length, loaded_cover_count: loaded.length, image_states };
})()`);
};

// Cover commit/loading is asynchronous. Bounded read-only polling: never
// repeat confirmation or publish clicks while waiting for image loads.
const waitCoverReadiness = async (timeoutMs = 60000) => {
  const deadline = Date.now() + timeoutMs;
  let state = await readCoverReadiness();
  while (!state.ready && state.blocker === 'COVER_INCOMPLETE' && Date.now() < deadline) {
    await wait(1);
    state = await readCoverReadiness();
  }
  return state;
};

// Allow the modal-close and cover-upload transition to finish once. A timeout
// is a preparation error, never authority to click again or to publish.
const waitCoverCommit = async (timeoutMs = 60000) => {
  const deadline = Date.now() + timeoutMs;
  let state = await readCoverReadiness();
  while (!state.ready && Date.now() < deadline) {
    await wait(1);
    state = await readCoverReadiness();
  }
  if (!state.ready) throw new Error(state.blocker + '：封面确认后未完成三图入槽；禁止重复确认或发布');
  return state;
};
