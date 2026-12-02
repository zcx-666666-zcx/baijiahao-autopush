// e6_checkpoint_cover_ready · 确认封面就绪


// readCoverReadiness() remains the only readiness authority.
const coverReadiness = await waitCoverReadiness();
cliLog('COVER_READINESS ' + JSON.stringify(coverReadiness));
if (!coverReadiness.ready) throw new Error(coverReadiness.blocker === 'COVER_DIALOG_OPEN'
  ? 'COVER_DIALOG_OPEN：封面弹窗尚未关闭，封面未提交；禁止点击发布'
  : 'COVER_INCOMPLETE：三张真实封面未全部加载；禁止点击发布');

const bodySources = await readBodySources();
if (bodySources.length !== 4) throw new Error('body image contract failed: ' + bodySources.length);
await checkpoint('cover_ready', { coverSources: [bodySources[0], bodySources[2], bodySources[3]] });
