// 选择唯一可见标题编辑器；隐藏 Lexical 框不作为输入目标。
await bjhLocateTitle();
await waitForElement(TITLE_SELECTOR, { timeout: 20 });
