'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function createGeneration({ directory, safeStorage }) {
  const filename = path.join(directory, 'model-settings.enc');
  async function read() {
    try {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密服务不可用');
      const value = JSON.parse(safeStorage.decryptString(await fs.readFile(filename)));
      if (typeof value.key !== 'string' || typeof value.model !== 'string') throw new Error('模型设置无效');
      return value;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  return {
    async settings() { const value = await read(); return { configured: Boolean(value?.key), model: value?.model || '' }; },
    async save({ key, model }) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密服务不可用，无法保存密钥');
      if (typeof model !== 'string' || !/^[a-zA-Z0-9._:-]{1,120}$/.test(model)) throw new Error('模型名称无效');
      const previous = await read();
      const selected = typeof key === 'string' && key.trim() ? key.trim() : previous?.key;
      if (!selected || selected.length > 1024 || /[\r\n]/.test(selected)) throw new Error('请填写 OpenAI API 密钥');
      const encoded = safeStorage.encryptString(JSON.stringify({ key: selected, model }));
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = path.join(directory, `model-${randomUUID()}.tmp`);
      try { await fs.writeFile(temporary, encoded, { mode: 0o600, flag: 'wx' }); await fs.rename(temporary, filename); }
      catch (error) { await fs.unlink(temporary).catch(() => {}); throw error; }
      return { configured: true, model };
    },
    async generate({ exhibition, notes, priorTitles = [] }) {
      const settings = await read();
      if (!settings) throw new Error('请先设置模型和 API 密钥');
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
      let response;
      try {
        response = await fetch('https://api.openai.com/v1/responses', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120000),
          headers: { Authorization: `Bearer ${settings.key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: settings.model, instructions: '根据用户提供的展会资料撰写百家号文章草稿。不得编造事实，不要包含电话、微信、二维码或外链。priorTitles 是同一批次已生成的标题，尽量使用不同标题和切入角度，不得为求变化编造事实。输出 JSON 对象，字段为 title 和 body，正文写为四段，用两个换行分隔。', input: content, text: { format: { type: 'json_object' } } })
        });
      } catch { throw new Error('无法连接模型服务，请检查网络后重试'); }
      if (!response.ok) throw new Error(`模型请求失败（${response.status}），请检查密钥、模型和额度`);
      const result = await response.json();
      const output = (result.output || []).flatMap(item => item.content || []).find(item => item.type === 'output_text')?.text;
      let draft;
      try { draft = JSON.parse(output); } catch { throw new Error('模型返回内容格式无效，请重试'); }
      if (typeof draft.title !== 'string' || !draft.title.trim() || draft.title.length > 200 || typeof draft.body !== 'string' || !draft.body.trim() || draft.body.length > 100000) throw new Error('模型返回的文章内容无效');
      return { title: draft.title.trim(), body: draft.body.trim() };
    }
  };
}
module.exports = { createGeneration };
