// Lexical 会在焦点/重渲染时丢掉 DOM Range，Backspace 可能只删末尾一字。
// Ego 原生 fill 支持 contenteditable；清空后必须读回空字符串再进入填写。
await bjhLocateTitle();
if (typeof taskSpace === 'function') {
  const titlePage = await bjhPageHandle();
  try { await titlePage.fill(TITLE_SELECTOR, ''); }
  catch (error) {
    // 空 Lexical 常留下一个换行；只有真实回读为空才允许忽略 fill 回执差异。
    if (await readTitle() !== '') throw error;
  }
} else {
  // 保留已有 Windows 适配器，但同样不能在残留标题上追加。
  await js(String.raw`(() => {
    const editor = document.querySelector(${TITLE_SELECTOR_JSON});
    if (!editor) throw new Error('TITLE_CLEAR_FAILED：标题框不存在');
    editor.focus();
    const range = document.createRange(); range.selectNodeContents(editor);
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  })()`);
  await pressKey('Backspace');
}
if (await readTitle() !== '') throw new Error('TITLE_CLEAR_FAILED：标题未清空；禁止追加或提交');
