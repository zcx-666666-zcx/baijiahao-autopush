// f3_confirm_publish · 确认发布（测试门禁）
// 只确认最终按钮可见，绝不点击发布。
// 页面辅助注入不随导航保留，使用前先确保注入
await bjhEnsure();
await requirePreparedBody();

const coverReadiness = await readCoverReadiness();
cliLog('COVER_READINESS ' + JSON.stringify(coverReadiness));
if (!coverReadiness.ready) throw new Error(coverReadiness.blocker === 'COVER_DIALOG_OPEN'
  ? 'COVER_DIALOG_OPEN：封面弹窗尚未关闭，封面未提交；禁止点击发布'
  : 'COVER_INCOMPLETE：三张真实封面未全部加载；禁止点击发布');


const publishButton = await js(String.raw`
(() => {
  const button = [...document.querySelectorAll('button')]
    .find(el => window.__egoVisible(el) && (el.innerText || '').trim() === '发布');
  if (!button) return { visible: false };
  button.setAttribute('data-ego-publish-gate', '1');
  return { visible: true, disabled: Boolean(button.disabled), text: (button.innerText || '').trim() };
})()`);
if (!publishButton?.visible) throw new Error('final publish button not found');
cliLog('PUBLISH_GATE ' + JSON.stringify({ ...publishButton, clicked: false, mode: 'test', confirmed: true }));
cliLog('PUBLISH_CONFIRM_REQUIRED 最终发布只由人工在正式流程处理；测试脚本不会代点击');
