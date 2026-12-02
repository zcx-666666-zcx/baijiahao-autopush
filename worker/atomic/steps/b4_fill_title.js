// 清空后的编辑器可能重渲染/失焦；输入前恢复同一真实标题框的焦点。
await bjhLocateTitle();
await click(TITLE_SELECTOR, { label: 'focus title before typing' });
await typeText(A.title);
for (let attempt = 0; attempt < 10; attempt++) {
  if (await readTitle() === A.title) break;
  await wait(0.3);
}
if (await readTitle() !== A.title) throw new Error('标题输入未回读一致；停止准备，不提交');
