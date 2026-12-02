// a1_open_task_space · 打开任务空间
// useOrCreateTaskSpace · 本次流程随机 ID，并由后续步骤复用

// 任务空间由执行器在脚本头部创建，这一步只需确认它已就绪
cliLog('TASK_SPACE ' + task.id);
