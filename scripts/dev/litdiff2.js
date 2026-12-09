#!/usr/bin/env node
/**
 * 用簡單正規表達式抓字面值（不追蹤程式結構，避免 difflit.js 被正規表達式字面值帶偏），
 * 列出「新版才有、而且套完規則後仍是英文」的字串。
 *
 * 用法：node scripts/dev/litdiff2.js <舊版> <新版原始檔> <新版套完規則的成品>
 *
 * 舊版那個參數若給「上一版的翻譯成品」，列出的就包含「上一版是中文、這一版變回英文」的句子——
 * Claude Code 重新打包（例如 2.1.332 拆檔）讓大量錨點失效時，這是最快找出退化的方法。
 */
const fs = require('fs');
const [OLD, NEW, OUT] = process.argv.slice(2);
const grab = (s) => {
    const set = new Set();
    const re = /"((?:[^"\\\n]|\\.){3,400})"|`((?:[^`\\]|\\.){3,600})`|'((?:[^'\\\n]|\\.){3,400})'/g;
    let m;
    while ((m = re.exec(s))) {
        const t = m[1] ?? m[2] ?? m[3];
        if (/[A-Za-z]{2,}[^A-Za-z]+[A-Za-z]{2,}/.test(t) && /\b[a-z]{2,}\b/.test(t) && / /.test(t)) set.add(t);
    }
    return set;
};
const dec = require('../../lib/translator').decodeUnicodeEscapes;
const a = grab(dec(fs.readFileSync(OLD, 'utf8')));
const out = fs.readFileSync(OUT, 'utf8');
const b = grab(dec(fs.readFileSync(NEW, 'utf8')));
const rows = [];
for (const t of b) {
    if (a.has(t)) continue;
    if (/[{};=]\s*[A-Za-z_$]+\(|=>|function |\)\{|\.prototype|&&|\|\|/.test(t)) continue; // 程式碼片段
    if (out.includes(t)) rows.push(t);
}
console.log('新版新增且仍是英文：', rows.length);
rows.forEach((t) => console.log(' - ', t.slice(0, 240)));
