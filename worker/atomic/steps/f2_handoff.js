// f2_handoff · 交给人工确认
// handOffTaskSpace · 不点最终发布

const handoff = await handOffTaskSpace(task.id);
cliLog('PREPARE_HANDOFF ' + JSON.stringify(handoff));
