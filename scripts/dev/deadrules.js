#!/usr/bin/env node
/**
 * 找出「上一版有命中、這一版沒命中」的規則（依序套用，模擬實際行為）。
 * Claude Code 重新 minify 換掉變數名時，寫死變數名的規則會整批失效，這支能一次列出來。
 *
 * 用法：node scripts/dev/deadrules.js <translations/zh-TW.json> <上一版 index.js.bak> <這一版 index.js.bak>
 *
 * 輸出每條失效規則的索引與原文。接著用 regress.js 看哪些句子真的變回英文；
 * 原文已被 Claude 刪掉或改寫的，掃描報告或 puresweep.py 會列出新句子。
 */
const fs = require('fs');
const [PACK, OLD, NEW] = process.argv.slice(2);
const pack = JSON.parse(fs.readFileSync(PACK, 'utf8'));
function hits(file) {
    let c = require('../../lib/translator').decodeUnicodeEscapes(fs.readFileSync(file, 'utf8'));
    return pack.translations.map((r) => {
        if (r.regex) {
            const n = (c.match(new RegExp(r.original, r.flags || 'g')) || []).length;
            if (n) c = c.replace(new RegExp(r.original, r.flags || 'g'), r.chinese);
            return n;
        }
        const n = c.split(r.original).length - 1;
        if (n) c = c.replaceAll(r.original, r.chinese);
        return n;
    });
}
const a = hits(OLD), b = hits(NEW);
let k = 0;
pack.translations.forEach((r, i) => {
    if (a[i] > 0 && b[i] === 0) { k++; console.log(i, JSON.stringify(r.original).slice(0, 160)); }
});
console.log(`共 ${k} 條在新版失效`);
