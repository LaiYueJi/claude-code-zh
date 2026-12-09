#!/usr/bin/env node
/**
 * 退化檢查：上一版原文有、上一版成品已翻掉的字面值，在這一版成品裡仍是英文的。
 * 只比對完全相同的字面值（文案改寫的請看掃描報告與 puresweep.py）；短字（Edit、Failed）
 * 常因出現次數變動而誤報，要回頭看前後文確認。
 *
 * 用法：node scripts/dev/regress.js <上一版 index.js.bak> <上一版成品> <這一版成品>
 * 成品用 emit.js 產生。輸出「原文次數/上一版成品剩下次數->這一版成品次數」。
 */
const fs = require('fs');
const [SRC_OLD, OUT_OLD, OUT_NEW] = process.argv.slice(2);
const grab = (s) => {
    const m = new Map();
    const re = /"((?:[^"\\\n]|\\.){2,400})"|`((?:[^`\\]|\\.){2,600})`/g;
    let x;
    while ((x = re.exec(s))) {
        const t = x[1] ?? x[2];
        if (/[A-Za-z]{2,}/.test(t)) m.set(t, (m.get(t) || 0) + 1);
    }
    return m;
};
const so = grab(require('../../lib/translator').decodeUnicodeEscapes(fs.readFileSync(SRC_OLD, 'utf8')));
const oo = grab(fs.readFileSync(OUT_OLD, 'utf8'));
const on = grab(fs.readFileSync(OUT_NEW, 'utf8'));
for (const [t, n] of so) {
    const left = oo.get(t) || 0;
    if (left < n) {
        const nn = on.get(t) || 0;
        if (nn > left) console.log(`${n}/${left}->${nn}\t${JSON.stringify(t).slice(0, 200)}`);
    }
}
