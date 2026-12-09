#!/usr/bin/env node
/**
 * 找出程式裡把 aria-label 當成 CSS 選擇器比對的地方（[aria-label="..."]），
 * 並檢查成品中該 aria-label 屬性有沒有被翻掉——屬性翻了、選擇器沒翻，比對就會失效。
 *
 * 用法：node scripts/dev/ariasel.js <原始 index.js> <成品 index.js>
 * 2.1.335 起出現 [aria-label="Stop"]、[aria-label="Details of the request"] 這類選擇器。
 */
const fs = require('fs');
const [SRC, OUT] = process.argv.slice(2);
const src = require('../../lib/translator').decodeUnicodeEscapes(fs.readFileSync(SRC, 'utf8')), out = fs.readFileSync(OUT, 'utf8');
const sel = new Map();
const re = /\[aria-label=\\?["']([^"'\\\]]+)\\?["']\]/g;
let m;
while ((m = re.exec(src))) sel.set(m[1], (sel.get(m[1]) || 0) + 1);
let bad = 0;
for (const [label, n] of sel) {
    const attrSrc = src.split(`"aria-label":"${label}"`).length - 1;
    const attrOut = out.split(`"aria-label":"${label}"`).length - 1;
    const selOut = (out.match(new RegExp(`\\[aria-label=\\\\?["']${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\\\?["']\\]`, 'g')) || []).length;
    const ok = attrOut === attrSrc || selOut === 0;
    if (!ok) bad++;
    console.log(`${ok ? 'OK ' : '✗  '} 選擇器 [aria-label="${label}"] ×${n}；屬性 原始 ${attrSrc} → 成品 ${attrOut}；成品中仍以英文比對 ${selOut} 處`);
}
console.log(sel.size ? `共 ${sel.size} 個選擇器，${bad} 個屬性已被翻掉但選擇器仍是英文` : '沒有 aria-label 選擇器');
process.exitCode = bad ? 1 : 0;
