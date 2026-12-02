// f3b_click_publish · 点击确认发布按钮操作：真实点击最终「发布」按钮
//
// 前置门禁：atomic_runner.py 发现带 publish-动作的步骤且命令行没有
// --execute-publish 时，会在任何浏览器动作之前停下并报错；测试台会带
// --execute-publish，所以点击该步骤即执行一次真实点击。
// 点击走受信任的真实指针 page.mouse.click；验证码/拼图按 AGENTS.md 2026-09-30 授权处理，
// 出现验证码或风控立即停机交人工。
await bjhEnsure();
await requireAutomaticContentOff();

const coverReadiness = await readCoverReadiness();
cliLog('COVER_READINESS ' + JSON.stringify(coverReadiness));
if (!coverReadiness.ready) throw new Error(coverReadiness.blocker === 'COVER_DIALOG_OPEN'
  ? 'COVER_DIALOG_OPEN：封面弹窗尚未关闭，封面未提交；禁止点击发布'
  : 'COVER_INCOMPLETE：三张真实封面未全部加载；禁止点击发布');


// 发布前二次核验文章身份：任务空间若因复用、恢复或旧流程污染而落到
// 另一篇文章，即使存在可点击的「发布」按钮也必须拒绝，避免点错稿。
const titleActual = await readTitle();
if (!titleActual) throw new Error('发布前无法读取当前文章标题，拒绝点击');
if (titleActual !== A.title) {
  cliLog('EXECUTE_PUBLISH_TITLE_MISMATCH ' + JSON.stringify({ expected: A.title, actual: titleActual }));
  throw new Error('发布前文章标题不匹配，拒绝点击：' + titleActual);
}
cliLog('EXECUTE_PUBLISH_TITLE_OK ' + JSON.stringify({ title: titleActual }));

const gateState = await js(String.raw`
(() => {
  const button = document.querySelector('[data-ego-publish-gate="1"]')
    || [...document.querySelectorAll('button')]
      .find(el => window.__egoVisible(el) && (el.innerText || '').trim() === '发布');
  if (!button) return { visible: false };
  button.setAttribute('data-ego-publish-gate', '1');
  button.scrollIntoView({ block: 'center', inline: 'center' });
  const r = button.getBoundingClientRect();
  if (!r.width || !r.height) return { visible: true, zero: true };
  return {
    visible: true,
    zero: false,
    disabled: Boolean(button.disabled),
    x: r.left + r.width / 2,
    y: r.top + r.height / 2,
  };
})()`);
if (!gateState?.visible) throw new Error('百家号最终「发布」按钮未找到');
if (gateState.zero) throw new Error('百家号最终「发布」按钮尺寸为 0');
if (gateState.disabled) throw new Error('百家号最终「发布」按钮处于禁用状态');
cliLog('EXECUTE_PUBLISH_GATE ' + JSON.stringify(gateState));

const deliverPage = await bjhPageHandle();

const deliverLabel = '百家号最终提交按钮（点击确认发布按钮操作）';
await deliverPage.mouse.click(gateState.x, gateState.y, { label: deliverLabel });
cliLog('EXECUTE_PUBLISH_CLICKED ' + JSON.stringify({
  label: deliverLabel,
  x: Math.round(gateState.x),
  y: Math.round(gateState.y),
}));

// 发布点击只允许发生一次。点击后必须等待可观察的成功证据：
// 1) URL 进入发布后页面；或
// 2) 页面出现明确成功/审核中文本。
// 不能再用固定 5 秒后读一次 URL 的方式判断，否则平台响应稍慢就会被误判为不确定，
// 也不能在超时后再次点击。
const readAfterClick = async () => {
  let url = '';
  let title = '';
  let observation = {};
  let probeFailed = false;
  try { url = await deliverPage.url(); } catch { probeFailed = true; }
  try { title = await deliverPage.title(); } catch { probeFailed = true; }
  try {
    observation = await deliverPage.evaluate(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      // Inspect UI status only; omit article content, account data and raw HTML.
      const statusNodes = [...document.querySelectorAll('[role="alert"], [role="status"], .cheetah-message, .cheetah-notification, .cheetah-modal-wrap, [role="dialog"], [class*="error-tip"], [class*="errorTip"], [class*="success-tip"], [class*="publish-success"]')].filter(visible);
      const statusText = statusNodes.map(el => (el.innerText || '').replace(/\s+/g, ' ')).join(' ');
      const successText = /提交成功|正在审核中|发布成功|已经发布成功了/.test(statusText)
        && !/未提交成功|提交失败|发布失败|未发布成功|审核未通过/.test(statusText);
      const dialogs = [...document.querySelectorAll('.cheetah-modal-wrap, [role="dialog"]')].filter(visible);
      const allowed = new Set(['立即发布', '确认发布', '继续发布', '发布', '确定', '取消']);
      const dialog_buttons = [...new Set(dialogs.flatMap(el => [...el.querySelectorAll('button')]
        .filter(visible).map(button => (button.innerText || '').trim()).filter(label => allowed.has(label))))];
      const confirmation = dialog_buttons.some(label => ['立即发布', '确认发布', '继续发布'].includes(label));
      const challengeVisible = [...document.querySelectorAll('iframe[src*="captcha"], iframe[src*="verify"], #TencentCaptcha, #tcaptcha_iframe')].some(visible);
      const validation_codes = [];
      for (const [code, pattern] of [
        ['TITLE_REQUIRED', /请(?:输入|填写).{0,4}标题|标题不能为空/],
        ['BODY_REQUIRED', /正文不能为空|请输入正文|请填写内容/],
        ['COVER_REQUIRED', /请选择.{0,4}封面|封面不能为空/],
        ['DECLARATION_REQUIRED', /请选择.{0,6}(?:创作来源|声明)|请勾选.{0,6}协议/],
        ['PLATFORM_REFUSED', /发布失败|审核未通过|内容不符合|风控|安全拦截/],
      ]) if (pattern.test(statusText)) validation_codes.push(code);
      const blocker = challengeVisible ? 'verification_required'
        : confirmation ? 'confirmation_required'
        : validation_codes.length ? 'validation_failed' : '';
      return { successText, blocker, dialog_buttons, validation_codes, challenge_visible: challengeVisible };
    });
  } catch { probeFailed = true; }
  const successUrl = /^https:\/\/baijiahao\.baidu\.com\/builder\/rc\/clue(?:[\/?#]|$)/.test(url);
  return { url, title, ...observation, successUrl, probe_failed: probeFailed,
           blocker: observation.blocker || (probeFailed ? 'probe_failed' : '') };
};

let afterClick = null;
let publishConfirmed = false;
const publishWaitStart = Date.now();
while (Date.now() - publishWaitStart < 30000) {
  afterClick = await readAfterClick();
  if (afterClick.successUrl || afterClick.successText) {
    publishConfirmed = true;
    break;
  }
  await wait(1);
}
if (!afterClick) afterClick = await readAfterClick();
afterClick = {
  ...afterClick,
  waited_ms: Date.now() - publishWaitStart,
  publish_confirmed: publishConfirmed,
};
cliLog('EXECUTE_PUBLISH_AFTER ' + JSON.stringify(afterClick));
if (!publishConfirmed) {
  cliLog('EXECUTE_PUBLISH_UNCERTAIN ' + JSON.stringify(afterClick));
  const reason = {
    confirmation_required: '发布确认弹窗仍待处理（未自动点击未知弹窗）',
    verification_required: '平台要求人工安全验证',
    validation_failed: '平台字段校验或拒绝提示：' + (afterClick.validation_codes || []).join('、'),
    probe_failed: '发布后页面探测失败',
  }[afterClick.blocker] || '仍停在编辑器，未观察到成功或审核状态';
  throw new Error('百家号发布点击后未确认成功：' + reason + '；已停止，不会再次点击');
}
await wait(1);
