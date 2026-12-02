// a3_check_login · 检查登录状态
// pageInfo · URL 命中 passport/login 则停机交人工

const info = await pageInfo();
cliLog('PAGE ' + JSON.stringify(info));
if (/passport|login/i.test(info.url)) throw new Error('login required: ' + info.url);
