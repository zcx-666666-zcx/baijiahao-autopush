'use strict';

function webUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function parseAddress(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 4096 || /[\x00-\x1f\x7f]/.test(input)) throw new Error('请输入有效的网址或搜索内容');
  const value = input.trim();
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value) || /^[a-z][a-z\d+.-]*:/i.test(value) && !/^localhost:\d+(?:[/?#]|$)/i.test(value)) {
    const url = webUrl(value);
    if (!url) throw new Error('只能打开网页地址');
    return url;
  }
  if (!/\s/.test(value) && /^(?:localhost(?::\d+)?|(?:[a-z\d-]+\.)+[a-z\d-]+)(?::\d+)?(?:[/?#]|$)/i.test(value)) {
    const url = webUrl(`${/^localhost(?::\d+)?(?:[/?#]|$)/i.test(value) ? 'http' : 'https'}://${value}`);
    if (url) return url;
  }
  return `https://www.baidu.com/s?wd=${encodeURIComponent(value)}`;
}

module.exports = { parseAddress, webUrl };
