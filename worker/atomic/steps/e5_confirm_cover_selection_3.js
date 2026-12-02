// Compatibility checkpoint 3: never repeat the cover commit click.
const readiness = await readCoverReadiness();
cliLog('COVER_CONFIRM_CHECKPOINT ' + JSON.stringify({ confirmation: 3, ...readiness }));
if (!readiness.ready) throw new Error(readiness.blocker + '：三图封面未就绪；禁止重复确认或发布');
