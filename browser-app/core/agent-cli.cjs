#!/usr/bin/env node
'use strict';
const path = require('node:path');
const os = require('node:os');
const { request } = require('./local-channel.cjs');
const [operation, ...values] = process.argv.slice(2);
const names = { tabs: 'listTabs', snapshot: 'snapshot', navigate: 'navigate', click: 'click', fill: 'fill' };
if (!names[operation]) { console.error('Usage: agent-cli.cjs tabs | snapshot <tab> | navigate <tab> <url> | click <tab> <ref> | fill <tab> <ref> <text>'); process.exit(2); }
const directory = process.env.BJH_BROWSER_DATA_DIR || (process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'exhibition-ai-browser') : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'exhibition-ai-browser') : path.join(os.homedir(), '.config', 'exhibition-ai-browser'));
const args = values.map((value, index) => index === 0 ? Number(value) : value);
request({ directory, operation: names[operation], args }).then(value => console.log(JSON.stringify(value))).catch(error => { console.error(error.message); process.exitCode = 1; });
