'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const LEGACY_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const SYSTEM_PROMPT = '根据用户提供的展会资料撰写百家号文章草稿。不得编造事实，不要包含电话、微信、二维码或外链。priorTitles 是同一批次已生成的标题，尽量使用不同标题和切入角度，不得为求变化编造事实。输出 JSON 对象，字段为 title 和 body，正文写为四段，用两个换行分隔。';

function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\?#]/u.test(value.trim())) {
    throw new Error('请填写有效的 HTTPS Base URL');
  }
  let url;
  try { url = new URL(value.trim()); }
  catch { throw new Error('请填写有效的 HTTPS Base URL'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Base URL 必须使用 HTTPS，且不能包含账号或密钥');
  const pathname = url.pathname.replace(/\/+$/, '');
  if (/\/(?:chat\/completions|responses)$/i.test(pathname)) {
    throw new Error('请填写 Base URL，不要包含 /chat/completions 或 /responses');
  }
  return url.origin + pathname;
}

function isProtocol(value) {
  return value === 'chat' || value === 'responses';
}

function metadata(value) {
  return {
    configured: Boolean(value?.key),
    model: value?.model ?? '',
    baseUrl: value?.baseUrl ?? '',
    endpoint: value ? requestEndpoint(value) : '',
    protocol: value?.protocol ?? 'chat'
  };
}

function requestEndpoint({ baseUrl, protocol }) {
  return `${baseUrl}/${protocol === 'responses' ? 'responses' : 'chat/completions'}`;
}

async function readModelResponse(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('模型服务没有返回响应正文');
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('模型响应超过 2 MB');
      }
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  try { return JSON.parse(body + decoder.decode()); }
  catch { throw new Error('模型服务没有返回有效的 JSON 响应'); }
}

async function requestText(settings, input, { instructions, timeout = 120000 } = {}) {
  const { baseUrl, model, protocol, key } = settings;
  const responses = protocol === 'responses';
  const payload = responses
    ? { model, input, ...(instructions ? { instructions } : {}) }
    : { model, messages: [
      ...(instructions ? [{ role: 'system', content: instructions }] : []),
      { role: 'user', content: input }
    ] };
  if (responses && instructions && baseUrl === LEGACY_OPENAI_BASE_URL) payload.text = { format: { type: 'json_object' } };
  let response;
  try {
    response = await fetch(requestEndpoint(settings), {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeout),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (error) {
    if (error.name === 'TimeoutError') throw new Error('模型服务请求超时');
    throw new Error('无法连接模型服务，请检查 Base URL 和网络');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status >= 300 && response.status < 400) throw new Error('模型服务返回了重定向，请配置最终 Base URL');
    throw new Error(`模型请求失败（${response.status}），请检查地址、协议、密钥、模型和额度`);
  }
  const result = await readModelResponse(response);
  const choice = result?.choices?.[0];
  if (instructions && (responses ? result?.status === 'incomplete' : choice?.finish_reason === 'length')) {
    throw new Error('模型输出被截断，请检查供应商的输出长度限制');
  }
  const output = responses
    ? (Array.isArray(result?.output) ? result.output : [])
      .flatMap(item => Array.isArray(item?.content) ? item.content : [])
      .filter(item => item?.type === 'output_text' && typeof item.text === 'string')
      .map(item => item.text).join('')
    : choice?.message?.content;
  if (typeof output !== 'string' || !output.trim()) throw new Error('模型接口未返回可用文本，请检查协议与模型');
  return output.trim();
}

function createGeneration({ directory, safeStorage }) {
  const filename = path.join(directory, 'model-settings.enc');
  async function read() {
    try {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密服务不可用');
      const value = JSON.parse(safeStorage.decryptString(await fs.readFile(filename)));
      if (typeof value?.key !== 'string' || typeof value.model !== 'string') throw new Error('模型设置无效');
      const baseUrl = normalizeBaseUrl(value.baseUrl ?? LEGACY_OPENAI_BASE_URL);
      const protocol = value.protocol ?? 'responses';
      if (!isProtocol(protocol)) throw new Error('模型协议无效');
      return { key: value.key, model: value.model, baseUrl, protocol };
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function readRequired() {
    const value = await read();
    if (!value?.key) throw new Error('请先设置模型和 API 密钥');
    return value;
  }
  return {
    async settings() { return metadata(await read()); },
    async save({ key, model, baseUrl, protocol }) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密服务不可用，无法保存密钥');
      if (typeof model !== 'string' || !/^[^\s\x00-\x1f\x7f]{1,512}$/u.test(model.trim())) throw new Error('模型名称无效');
      const previous = await read();
      const selectedBase = normalizeBaseUrl(baseUrl ?? previous?.baseUrl ?? '');
      const selectedProtocol = protocol ?? previous?.protocol ?? 'chat';
      if (!isProtocol(selectedProtocol)) throw new Error('模型协议无效');
      const selectedKey = typeof key === 'string' && key.trim() ? key.trim()
        : previous?.baseUrl === selectedBase ? previous.key : '';
      if (!selectedKey && previous?.key) throw new Error('修改 Base URL 后，请填写该地址的 API 密钥');
      if (!/^[\x21-\x7e]{1,1024}$/.test(selectedKey)) throw new Error('请填写有效的模型 API 密钥');
      const value = { key: selectedKey, model: model.trim(), baseUrl: selectedBase, protocol: selectedProtocol };
      const encoded = safeStorage.encryptString(JSON.stringify(value));
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = path.join(directory, `model-${randomUUID()}.tmp`);
      try { await fs.writeFile(temporary, encoded, { mode: 0o600, flag: 'wx' }); await fs.rename(temporary, filename); }
      catch (error) { await fs.unlink(temporary).catch(() => {}); throw error; }
      return metadata(value);
    },
    async test() {
      const settings = await readRequired();
      await requestText(settings, 'Reply with only OK.', { timeout: 30000 });
      return { model: settings.model };
    },
    async generate({ exhibition, notes, priorTitles = [] }) {
      const settings = await readRequired();
      if (!exhibition || typeof exhibition.name !== 'string' || !exhibition.name.trim()) throw new Error('请选择展会');
      if (typeof notes !== 'string' || notes.length > 6000) throw new Error('补充要求过长');
      if (!Array.isArray(priorTitles) || priorTitles.length > 19 || priorTitles.some(title => typeof title !== 'string' || !title.trim() || title.length > 200)) throw new Error('已生成标题无效');
      const facts = { name: exhibition.name.trim() };
      for (const key of ['city', 'venue', 'address', 'start', 'end', 'organizer', 'scale', 'scope', 'highlights']) {
        const value = Object.hasOwn(exhibition, key) ? exhibition[key] : key === 'start' ? exhibition.start_time : key === 'end' ? exhibition.end_time : undefined;
        if (value !== undefined && value !== null && typeof value !== 'string') throw new Error('展会资料格式无效');
        if (typeof value === 'string' && value.trim()) facts[key] = value.trim();
      }
      const content = JSON.stringify({ exhibition: facts, notes, priorTitles });
      if (content.length > 30000) throw new Error('展会资料过长');
      const output = await requestText(settings, content, { instructions: SYSTEM_PROMPT });
      const fenced = /^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i.exec(output);
      let draft;
      try { draft = JSON.parse(fenced?.[1] ?? output); } catch { throw new Error('模型返回内容格式无效，请重试'); }
      if (typeof draft?.title !== 'string' || !draft.title.trim() || draft.title.length > 200 || typeof draft.body !== 'string' || !draft.body.trim() || draft.body.length > 100000) throw new Error('模型返回的文章内容无效');
      return { title: draft.title.trim(), body: draft.body.trim() };
    }
  };
}
module.exports = { createGeneration };
