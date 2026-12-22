#!/usr/bin/env node
/**
 * 用語法樹精確取出所有字串與樣板，列出「新版才有、套完規則後仍是英文」的文字。
 * litdiff2.js 靠正規表達式抓引號，遇到正規表達式字面值會錯位而漏抓；這支不會。
 * 解析器用 Node 內建的 acorn，不必另外安裝套件。
 *
 * 用法：node --expose-internals scripts/dev/astdiff.js <上一版原文> <上一版成品> <這一版成品>
 * 成品用 emit.js 產生。樣板裡的變數一律顯示成 ${}。標記的意思：
 *   新增　上一版原文沒有這段文字
 *   退化　上一版已經翻好，這一版又變回英文
 */
const fs = require('fs');
const acorn = require('internal/deps/acorn/acorn/dist/acorn');
const { decodeUnicodeEscapes } = require('../../lib/translator');
const [SRC_OLD, OUT_OLD, OUT_NEW] = process.argv.slice(2);

function grab(file) {
    const map = new Map();
    const add = (s, at) => { const e = map.get(s); if (e) e.n++; else map.set(s, { n: 1, at }); };
    const src = decodeUnicodeEscapes(fs.readFileSync(file, 'utf8'));
    // 不建語法樹走訪，直接用詞法器的回呼收集，快很多
    let tpl = [];
    acorn.parse(src, {
        ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true,
        onToken(t) {
            const k = t.type.label;
            if (k === 'string') { add(t.value, t.start); return; }
            if (k === '`') {
                const top = tpl[tpl.length - 1];
                if (top && top.open) { tpl.pop(); add(top.s, top.at); } else tpl.push({ s: '', at: t.start, open: true });
                return;
            }
            const top = tpl[tpl.length - 1];
            if (k === 'template' && top) { top.s += t.value; return; }
            if (k === '${' && top) { top.s += '${}'; top.open = false; top.depth = 0; tpl.push({ code: true, depth: 0 }); return; }
            if (top && top.code) {
                if (k === '{') top.depth++;
                else if (k === '}') { if (top.depth === 0) { tpl.pop(); tpl[tpl.length - 1].open = true; } else top.depth--; }
            }
        },
    });
    return map;
}

const a = grab(SRC_OLD), ao = grab(OUT_OLD), b = grab(OUT_NEW);
const looksText = (s) => {
    const t = s.replace(/\$\{\}/g, '').trim();
    if (!/[A-Za-z]{3}/.test(t)) return false;
    if (/\s/.test(t)) return /[A-Za-z]{2,}/.test(t);
    // 前後帶空格的小寫單字（"resets "）是句子碎片，畫面上看得到
    if (/^\s|\s$/.test(s) && /^[a-z]+$/.test(t)) return true;
    return /^[A-Z][a-z]+[.…:!?]?$/.test(t);
};
let n = 0;
for (const [s, e] of b) {
    if (!looksText(s)) continue;
    const src = a.get(s)?.n || 0, old = ao.get(s)?.n || 0;
    const tag = src === 0 ? (old ? '' : '新增') : (old < src && e.n > old ? '退化' : '');
    if (!tag) continue;
    n++;
    console.log(`${tag}\t${src}/${old}->${e.n}\t@${e.at}\t${JSON.stringify(s).slice(0, 400)}`);
}
console.log(`共 ${n} 條`);
