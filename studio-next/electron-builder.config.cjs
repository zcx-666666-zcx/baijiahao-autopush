'use strict';

module.exports = {
  appId: 'cloud.zhanhui.studio',
  productName: '展会云',
  directories: { output: 'release' },
  files: [
    'dist/**/*',
    '!dist/win-unpacked/**',
    '!dist/mac/**',
    '!dist/*.exe',
    '!dist/*.yml',
    'electron/**/*',
    'package.json'
  ],
  forceCodeSigning: true,
  publish: [{ provider: 'generic', url: 'https://zhanhui.cloud/baijiahao/studio-updates/' }],
  executableName: 'Zhanhui-Studio',
  win: { target: ['nsis'], verifyUpdateCodeSignature: true },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true, artifactName: 'Zhanhui-Studio-${version}-win.${ext}' },
  mac: { target: ['dmg', 'zip'], category: 'public.app-category.productivity' }
};
