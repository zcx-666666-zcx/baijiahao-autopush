import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Only these packaged preparation steps can run in the embedded browser.
const steps = Object.freeze([
  'a1_open_task_space', 'a2_open_publish_page', 'a3_check_login',
  'a4_wait_editor_frame', 'a5_checkpoint_editor_ready',
  'b1_locate_title', 'b2_focus_title', 'b3_clear_title', 'b4_fill_title',
  'b5_read_title', 'b6_verify_title', 'c1_clear_body', 'c2_insert_text_1',
  'c3_upload_image_1', 'c4_upload_image_2', 'c5_insert_text_2',
  'c6_upload_image_3', 'c7_insert_text_3', 'c8_upload_image_4',
  'c9_insert_text_4', 'c10_verify_body', 'd1_off_auto_video',
  'd3_off_ai_content', 'd4_on_news_to_dynamic', 'd5_checkpoint_options_ready',
  'e1_switch_three_cover', 'e2_clear_existing_covers', 'e3_open_cover_picker',
  'e4_select_remaining_covers', 'e5_confirm_cover_selection_1',
  'e5_confirm_cover_selection_2', 'e5_confirm_cover_selection_3',
  'e5_confirm_cover_selection_4', 'e6_checkpoint_cover_ready', 'f3_confirm_publish',
]);

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const atomicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'atomic');

function prepareData(article, imageFiles) {
  if (!article || typeof article.title !== 'string' || !article.title.trim() ||
      typeof article.body !== 'string' || !Array.isArray(imageFiles) || imageFiles.length !== 4 ||
      imageFiles.some(file => typeof file !== 'string' || !path.isAbsolute(file))) {
    throw new Error('需要标题、四段正文及四张图片。');
  }
  const paragraphs = article.body.split(/\n\s*\n/).map(part => part.trim()).filter(Boolean);
  if (paragraphs.length !== 4) throw new Error('正文必须包含四段。');
  const paras = paragraphs.map(text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'));
  return { title: article.title, paras, image_files: [...imageFiles] };
}

// The caller is trusted Electron main-process code and owns the task space.
export async function prepareArticle({ sdk, task, article, imageFiles, assertContext }) {
  if (!sdk || typeof sdk.taskSpace !== 'function' || !task ||
      typeof task.page !== 'function' || typeof assertContext !== 'function') {
    throw new Error('本机浏览器不可用。');
  }
  const data = prepareData(article, imageFiles);
  for (const image of data.image_files) {
    const stat = await fs.lstat(image);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 10 * 1024 * 1024) {
      throw new Error('图片文件无效。');
    }
  }
  await assertContext();
  const prelude = await fs.readFile(path.join(atomicDir, 'prelude.js'), 'utf8');
  const sources = await Promise.all(steps.map(name =>
    fs.readFile(path.join(atomicDir, 'steps', `${name}.js`), 'utf8')));
  const source = [
    'const task = { id: nativeTask.spaceId };',
    "const page = nativeTask.page('p1');",
    'const openOrReuseTab = async url => { await page.goto(url, { timeout: 45000, waitUntil: "domcontentloaded" }); return page.url(); };',
    'const pageInfo = async () => ({ url: await page.url(), title: await page.title() });',
    'const waitForElement = async (selector, opts = {}) => page.waitForSelector(selector, { timeout: (opts.timeout || 10) * 1000, state: "attached" });',
    'const js = async code => page.evaluate(code);',
    'const click = async (selector, opts = {}) => page.click(selector, { timeout: (opts.timeout || 15) * 1000, label: opts.label || "操作百家号页面" });',
    'const wait = async seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));',
    'const uploadFile = async (selector, file) => page.setInputFiles(selector, file);',
    'const pressKey = async key => page.keyboard.press(key);',
    'const typeText = async text => page.keyboard.insertText(text);',
    'const cliLog = () => {};',
    'const A = data;',
    prelude,
    ...sources.map(step => `await assertContext();\n{\n${step}\n}`),
    'await assertContext();',
  ].join('\n');
  const run = new AsyncFunction('nativeTask', 'taskSpace', 'data', 'assertContext', source);
  await run(task, sdk.taskSpace, data, assertContext);
  return { prepared: true, published: false };
}
