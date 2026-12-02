// b6_verify_title · 校验标题
// 与 A.title 比对 · 当前失败点 title content mismatch

const titleValue = await readTitle();
cliLog('TITLE_EXPECT ' + JSON.stringify(A.title));
cliLog('TITLE_ACTUAL ' + JSON.stringify(titleValue));
if (titleValue !== A.title) throw new Error('title content mismatch: ' + JSON.stringify(titleValue));
