'use strict';

module.exports = {
  appId: 'cloud.zhanhui.studio',
  productName: '展会云',
  directories: { output: 'release' },
  files: ['dist/**/*', 'electron/**/*', 'package.json'],
  forceCodeSigning: true,
  publish: [{ provider: 'generic', url: 'https://zhanhui.cloud/baijiahao/studio-updates/' }],
  win: { target: ['nsis'], verifyUpdateCodeSignature: true },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true },
  mac: { target: ['dmg', 'zip'], category: 'public.app-category.productivity' }
};
