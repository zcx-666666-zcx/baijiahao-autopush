// 图文发布只生成图文；视频与播客是各自独立的默认开关。
for (const name of ['自动生成视频', '自动生成播客']) {
  const off = await toggleOptionOff(name);
  cliLog('OPTION_OFF ' + JSON.stringify({ name, dispatched: off }));
}
await requireAutomaticContentOff();
