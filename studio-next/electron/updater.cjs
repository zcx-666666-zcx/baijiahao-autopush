'use strict';

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const FEED = 'https://zhanhui.cloud/baijiahao/studio-updates/';

function createUpdater({ app, autoUpdater, publish, assertCanInstall }) {
  let state = { phase: 'idle', version: app.getVersion(), message: '' };
  let busy = false;
  let ready = false;
  const set = update => { state = { ...state, ...update }; publish(state); };
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.on('update-available', info => set({ phase: 'available', latest: info.version, message: '' }));
  autoUpdater.on('update-not-available', () => { ready = false; set({ phase: 'current', latest: null, message: '' }); });
  autoUpdater.on('download-progress', info => set({ phase: 'downloading', progress: Math.max(0, Math.min(100, Math.round(info.percent || 0))) }));
  autoUpdater.on('update-downloaded', info => { ready = true; set({ phase: 'downloaded', latest: info.version, progress: 100, message: '' }); });
  autoUpdater.on('error', () => { ready = false; set({ phase: 'error', message: '更新失败，请检查网络或稍后重试' }); });
  function validateConfiguration() {
    if (!app.isPackaged) throw new Error('开发版本不能安装更新');
    if (!['win32', 'darwin'].includes(process.platform)) throw new Error('当前系统不支持更新');
    let config;
    try { config = YAML.parse(fs.readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8')); }
    catch { throw new Error('更新配置缺失'); }
    if (config?.provider !== 'generic' || config.url !== FEED) throw new Error('更新地址配置无效');
    if (process.platform === 'win32' && !(Array.isArray(config.publisherName) ? config.publisherName.some(value => typeof value === 'string' && value.trim()) : typeof config.publisherName === 'string' && config.publisherName.trim())) throw new Error('缺少 Windows 发布者签名配置');
  }
  async function run(action) {
    if (busy) throw new Error('更新操作正在进行');
    validateConfiguration();
    busy = true;
    try {
      if (action === 'check' || action === 'apply') {
        ready = false;
        set({ phase: 'checking', message: '', progress: 0 });
        await autoUpdater.checkForUpdates();
        if (action === 'apply' && state.phase === 'available') {
          set({ phase: 'downloading', progress: 0, message: '' });
          await autoUpdater.downloadUpdate();
          if (!ready || state.phase !== 'downloaded') throw new Error('更新下载结果无法确认');
          assertCanInstall();
          autoUpdater.quitAndInstall(false, true);
        }
      }
      else if (action === 'download') {
        if (state.phase !== 'available') throw new Error('请先检查新版本');
        set({ phase: 'downloading', progress: 0, message: '' }); await autoUpdater.downloadUpdate();
      } else throw new Error('操作不可用');
      return state;
    } catch (error) {
      if (ready && state.phase === 'downloaded') throw error;
      ready = false;
      set({ phase: 'error', message: error.message === '请先检查新版本' ? error.message : '更新失败，请检查网络或稍后重试' });
      throw error;
    } finally { busy = false; }
  }
  return {
    state: () => state,
    check: () => run('check'),
    download: () => run('download'),
    apply: () => run('apply'),
    install() {
      validateConfiguration();
      if (busy || !ready || state.phase !== 'downloaded') throw new Error('请先下载并验证更新');
      assertCanInstall();
      autoUpdater.quitAndInstall(false, true);
    }
  };
}

module.exports = { createUpdater };
