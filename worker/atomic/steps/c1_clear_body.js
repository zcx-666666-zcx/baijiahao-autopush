// c1_clear_body · 清空正文
// editor.setContent('')

await js(String.raw`
(() => {
  const iframe = document.querySelector('#ueditor_0');
  const e = iframe?.contentWindow?.editor;
  if (!e) throw new Error('editor iframe not ready');
  e.focus();
  e.setContent('');
})()`);
