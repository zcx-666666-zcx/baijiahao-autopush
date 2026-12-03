const completion = await completeTaskSpace(task.id, { keep: false });
if (!completion?.done) throw new Error('测试任务空间未关闭: ' + JSON.stringify(completion));
cliLog('TASK_SPACE_CLOSED ' + JSON.stringify({ task_id: task.id, mode: 'test' }));
