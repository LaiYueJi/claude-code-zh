#!/usr/bin/env node
/**
 * 清理專案根目錄的舊版 vsix，只保留最新的幾個版本（預設 5 個）。
 * 舊版仍可在 GitHub Release 下載，本機不需要全部留著。
 *
 * 用法：node scripts/prune-vsix.js [保留數量]
 * npm run build 打包完成後會自動執行。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const KEEP = Math.max(1, parseInt(process.argv[2], 10) || 5);
const NAME = /^claude-code-zh-(\d+)\.(\d+)\.(\d+)\.vsix$/;

const files = fs.readdirSync(ROOT)
    .map(name => ({ name, m: name.match(NAME) }))
    .filter(f => f.m)
    .map(f => ({ name: f.name, ver: f.m.slice(1, 4).map(Number) }))
    .sort((a, b) => b.ver[0] - a.ver[0] || b.ver[1] - a.ver[1] || b.ver[2] - a.ver[2]);

const stale = files.slice(KEEP);
if (!stale.length) {
    console.log(`vsix 共 ${files.length} 個，未超過保留數量 ${KEEP}，不需清理。`);
    process.exit(0);
}

for (const f of stale) fs.unlinkSync(path.join(ROOT, f.name));
const oldest = stale[stale.length - 1].ver.join('.'), newest = stale[0].ver.join('.');
console.log(`已刪除 ${stale.length} 個舊版 vsix（${oldest === newest ? oldest : `${oldest}～${newest}`}）`);
console.log(`保留：${files.slice(0, KEEP).map(f => f.ver.join('.')).join('、')}`);
