// d4_on_news_to_dynamic · 开启 图文转动态
// toggleOptionOn

const on = await toggleOptionOn("图文转动态");
cliLog('OPTION_ON ' + JSON.stringify({ name: "图文转动态", done: on }));
