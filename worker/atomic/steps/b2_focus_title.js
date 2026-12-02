// 原子单步执行同样重新定位真实标题框。
await bjhLocateTitle();
await click(TITLE_SELECTOR, { label: "focus title editor" });
