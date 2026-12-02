// b5_read_title · 读取标题
// 读 innerText.trim() 并打印实际值

const titleValue = await readTitle();
cliLog('TITLE_ACTUAL ' + JSON.stringify(titleValue));
cliLog('TITLE_LENGTH ' + titleValue.length);
