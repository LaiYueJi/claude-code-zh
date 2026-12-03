#!/usr/bin/env node
/**
 * 大量新字串的分析：對掃描清單的每一條，列出它在「套完現有規則的成品」中每個出現位置的前文，
 * 並從現有規則裡找出相同英文已有的譯法（繁簡各一），方便逐條決定錨點與用詞。
 *
 * 用法：node scripts/dev/occ.js <專案根目錄> <成品 index.js> <scan-sim 的輸出檔> <輸出 JSON>
 *
 * 輸出每條：{ s, occ: [{ pos, before, after }], tw, cn }
 *   before 取 60 字元、after 取 30 字元；tw／cn 是現有規則裡原文剛好等於 "s"（或 prop:"s"）時的譯文。
 */
const fs = require('fs'), path = require('path');
const [ROOT, OUT, SCAN, DEST] = process.argv.slice(2);
const s = fs.readFileSync(OUT, 'utf8');
const list = fs.readFileSync(SCAN, 'utf8').split('\n')
    .map((l) => l.match(/^\s*\d+\. (".*")$/)).filter(Boolean).map((m) => JSON.parse(m[1]));
const tw = JSON.parse(fs.readFileSync(path.join(ROOT, 'translations', 'zh-TW.json'), 'utf8')).translations;
const cn = JSON.parse(fs.readFileSync(path.join(ROOT, 'translations', 'zh-CN.json'), 'utf8')).translations;
// 現有譯法：原文是 "X" 或 某屬性:"X"
const known = new Map();
tw.forEach((r, i) => {
    if (r.regex) return;
    const m = r.original.match(/^(?:[A-Za-z_$"-]+:)?"((?:[^"\\]|\\.)*)"$/);
    const t = r.chinese.match(/^(?:[A-Za-z_$"-]+:)?"((?:[^"\\]|\\.)*)"$/);
    const c = cn[i].chinese.match(/^(?:[A-Za-z_$"-]+:)?"((?:[^"\\]|\\.)*)"$/);
    if (m && t && c && !known.has(m[1])) known.set(m[1], [t[1], c[1]]);
});
const rows = list.map((str) => {
    const occ = [];
    const needles = str.includes('${') ? [str.split('${')[0] || str] : ['"' + str + '"', '`' + str + '`'];
    for (const n of needles) {
        if (!n) continue;
        let p = -1;
        while ((p = s.indexOf(n, p + 1)) >= 0 && occ.length < 12)
            occ.push({ pos: p, before: s.slice(Math.max(0, p - 60), p), after: s.slice(p + n.length, p + n.length + 30) });
    }
    const k = known.get(str);
    return { s: str, occ, tw: k ? k[0] : null, cn: k ? k[1] : null };
});
fs.writeFileSync(DEST, JSON.stringify(rows, null, 1));
const withKnown = rows.filter((r) => r.tw).length;
console.log(`共 ${rows.length} 條；已有現成譯法 ${withKnown} 條；找不到出現位置 ${rows.filter((r) => !r.occ.length).length} 條`);
