#!/usr/bin/env node
/**
 * 判斷字串能不能翻：用語法樹收集程式裡所有「拿字串來比對」的地方，再看要翻的字串會不會被比到。
 *
 * 收集的比對處：===／!==、case、startsWith／endsWith／includes／indexOf／replace／split／has、
 * 陣列.includes、new Set([...])、正規表示式；比對對象是變數時，回頭找它宣告時的字串。
 * 「表[鍵]===x」這種拿整張對照表反查的寫法，表裡每個值都算被比對。
 *
 * 用法：
 *   node --expose-internals scripts/dev/strsafe.js <index.js 原文> <清單檔>
 *       清單檔每行一段文字（樣板變數寫成 ${}），印出每段有沒有被比對；OK＝沒有。
 *   node --expose-internals scripts/dev/strsafe.js <index.js 原文> --out <成品>
 *       檢查「原文有、成品被翻掉」的片語裡，哪些還會被比對（稽核整份翻譯包；單字太常撞名，不查）。
 *
 * 會誤報（同一個英文字別處剛好也有人比對），不會自動下結論；標出來的要回頭看前後文。
 */
const fs = require('fs');
const acorn = require('internal/deps/acorn/acorn/dist/acorn');
const { decodeUnicodeEscapes } = require('../../lib/translator');
const args = process.argv.slice(2);
const read = (f) => decodeUnicodeEscapes(fs.readFileSync(f, 'utf8'));
const src = read(args[0]);
const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });

const eq = new Map(), pre = new Map(), suf = new Map(), inc = new Map(), rx = [];
const put = (m, s, at) => { if (typeof s === 'string' && s.length > 1 && !m.has(s)) m.set(s, at); };
const consts = new Map(), tables = new Map(), later = [], lookups = [];
const lit = (n) => {
    if (!n) return undefined;
    if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
    if (n.type === 'TemplateLiteral') return n.quasis.map((q) => q.value.cooked).join('${}');
    return undefined;
};
// 節點可能是字串、變數、陣列或三元式，全部攤平
function each(n, cb) {
    if (!n) return;
    const s = lit(n);
    if (s !== undefined) return cb(s, n.start);
    if (n.type === 'Identifier') return void later.push([n.name, cb, n.start]);
    if (n.type === 'ArrayExpression') return n.elements.forEach((e) => each(e, cb));
    if (n.type === 'ConditionalExpression') { each(n.consequent, cb); each(n.alternate, cb); }
}
const METHODS = {
    startsWith: pre, endsWith: suf, includes: inc, indexOf: inc, lastIndexOf: inc,
    replace: inc, replaceAll: inc, split: inc, has: eq,
};
(function walk(n) {
    if (!n || typeof n.type !== 'string') return;
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) {
        if (lit(n.init) !== undefined || n.init.type === 'ArrayExpression') {
            if (!consts.has(n.id.name)) consts.set(n.id.name, []);
            consts.get(n.id.name).push(n.init);
        }
        if (n.init.type === 'ObjectExpression') {
            const vals = n.init.properties.map((p) => p.value).filter((v) => lit(v) !== undefined);
            if (vals.length) tables.set(n.id.name, [...(tables.get(n.id.name) || []), ...vals]);
        }
    }
    if (n.type === 'BinaryExpression' && /^[!=]==?$/.test(n.operator)) {
        for (const x of [n.left, n.right]) {
            each(x, (s, at) => put(eq, s, at));
            if (x.type === 'MemberExpression' && x.computed && x.object.type === 'Identifier') lookups.push([x.object.name, n.start]);
        }
    } else if (n.type === 'SwitchCase') each(n.test, (s, at) => put(eq, s, at));
    else if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed) {
        const m = Object.hasOwn(METHODS, n.callee.property.name) && METHODS[n.callee.property.name];
        if (m && n.arguments[0]) each(n.arguments[0], (s, at) => put(m, s, at));
        if (n.callee.property.name === 'includes') each(n.callee.object, (s, at) => put(eq, s, at));
        // ["a","b"].find((x) => t.startsWith(x))
        if (/^(find|some|every|filter|findLast)$/.test(n.callee.property.name) && /\.(startsWith|includes|endsWith)\(/.test(src.slice(n.arguments[0]?.start, n.arguments[0]?.end)))
            each(n.callee.object, (s, at) => put(pre, s, at));
    } else if (n.type === 'NewExpression' && n.callee.name === 'Set') each(n.arguments[0], (s, at) => put(eq, s, at));
    else if (n.type === 'Literal' && n.regex && /[A-Za-z]{4}/.test(n.regex.pattern.replace(/\\[pP]\{[^}]*\}/g, ''))) rx.push([n.value, n.start, n.regex.pattern.replace(/\\[A-Za-z]/g, ' ').match(/[A-Za-z]{4,}/g) || []]);
    for (const k in n) {
        if (k === 'type' || k === 'start' || k === 'end') continue;
        const v = n[k];
        if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') walk(v);
    }
})(ast);
for (let i = 0; i < later.length; i++) {
    const [name, cb, at] = later[i];
    if (name.length < 2) continue;
    for (const init of consts.get(name) || []) each(init, (s) => cb(s, at));
}

for (const [name, at] of lookups) for (const v of tables.get(name) || []) put(eq, lit(v), at);

// 樣板比對：${} 當成任意內容，只比開頭的固定文字
const fixed = (s) => s.split('${}');
function check(text) {
    const why = [], t = text;
    const show = (kind, k, at) => why.push(`${kind} ${JSON.stringify(k).slice(0, 60)} @${at}`);
    if (eq.has(t)) show('===', t, eq.get(t));
    for (const [k, at] of pre) { const h = fixed(k)[0]; if (h.length > 2 && (t.startsWith(h) || (t.length > 3 && h.startsWith(t)))) show('startsWith', k, at); }
    for (const [k, at] of suf) { const h = fixed(k).pop(); if (h.length > 3 && /[A-Za-z]{3}/.test(h) && t.endsWith(h)) show('endsWith', k, at); }
    for (const [k, at] of inc) { const h = fixed(k)[0]; if (h.length > 7 && /[A-Za-z]{4}/.test(h) && t.includes(h)) show('includes', k, at); }
    // 正規式要真的寫到這段文字裡的英文字才算，光是 .* 之類的萬用比對不算
    for (const [r, at, words] of rx) { if (!words.some((w) => t.includes(w))) continue; r.lastIndex = 0; const m = r.exec(t); if (m && words.some((w) => m[0].includes(w))) show('regex', String(r), at); }
    return why;
}
let bad = 0;
const report = (s) => { const w = check(s); if (w.length) { bad++; console.log(`!! ${JSON.stringify(s).slice(0, 110)}\n     ${w.slice(0, 5).join('\n     ')}`); } else if (args[1] !== '--out') console.log(`OK ${JSON.stringify(s).slice(0, 110)}`); };
if (args[1] === '--out') {
    const strings = (code) => { const m = new Map(); acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, onToken(t) { if (t.type.label === 'string') m.set(t.value, (m.get(t.value) || 0) + 1); } }); return m; };
    const a = strings(src), b = strings(read(args[2]));
    for (const [s, n] of a) if ((b.get(s) || 0) < n && /[A-Za-z]{2}.* .*[A-Za-z]{2}/.test(s)) report(s);
} else fs.readFileSync(args[1], 'utf8').split('\n').filter((l) => l.trim()).forEach((l) => report(l.replace(/\\n/g, '\n')));
console.log(`比對處：=== ${eq.size}、startsWith ${pre.size}、endsWith ${suf.size}、includes ${inc.size}、正規式 ${rx.length}；需要人工確認 ${bad} 條`);
