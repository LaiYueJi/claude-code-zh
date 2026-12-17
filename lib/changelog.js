const fs = require('fs');
const path = require('path');
const { compareVersion } = require('./pack');

/**
 * 更新日誌：從 CHANGELOG.md 取出版本段落，給更新通知的「查看更新內容」使用。
 *
 * VS Code 的右下角通知只能放一段純文字，所以通知裡只放一行摘要（該版第一個「### 」標題），
 * 完整內容寫成 Markdown 檔，再用內建的 Markdown 預覽開啟。
 */

const CHANGELOG_URL = 'https://github.com/LaiYueJi/claude-code-zh/blob/main/CHANGELOG.md';
// 跨很多版才更新時只列最近幾版，其餘請到 GitHub 看
const MAX_SECTIONS = 10;
const HEAD_RE = /^## \[(\d+(?:\.\d+)*)\][^\n]*$/gm;

/** 把 CHANGELOG 切成 [{ version, heading, body }]，順序與檔案相同（新的在前） */
function parseChangelog(md) {
    const text = String(md || '').replace(/\r\n?/g, '\n');
    const heads = [...text.matchAll(HEAD_RE)];
    return heads.map((m, i) => {
        const end = i + 1 < heads.length ? heads[i + 1].index : text.length;
        return { version: m[1], heading: m[0], body: text.slice(m.index + m[0].length, end).trim() };
    });
}

/**
 * 取 from（不含）到 to（含）之間的版本段落，新的在前。
 * from 沒有或不比 to 舊時，只取 to 那一版。
 */
function sectionsBetween(md, from, to) {
    const all = parseChangelog(md);
    const ranged = from && compareVersion(from, to) < 0;
    return all.filter(s => ranged
        ? compareVersion(s.version, from) > 0 && compareVersion(s.version, to) <= 0
        : compareVersion(s.version, to) === 0);
}

/** 一行摘要：該版第一個「### 」標題（例如「支援 Claude Code 2.1.351（介面繁簡各 37 條）」） */
function summaryOf(section) {
    const m = section && section.body.match(/^### +(.+)$/m);
    return m ? m[1].trim() : '';
}

/** 組出要在預覽中顯示的 Markdown */
function renderSections(sections, { title, note, moreLabel }) {
    const shown = sections.slice(0, MAX_SECTIONS);
    const out = [`# ${title}`, ''];
    if (note) out.push(`> ${note}`, '');
    for (const s of shown) out.push(s.heading, '', s.body, '');
    out.push('---', '', `[${moreLabel}](${CHANGELOG_URL})`, '');
    return out.join('\n');
}

/** 擴充功能內建的 CHANGELOG（VSIX 裡的檔名會變成小寫 changelog.md，兩種都試） */
function readBundledChangelog(extensionPath) {
    for (const name of ['CHANGELOG.md', 'changelog.md']) {
        try {
            return fs.readFileSync(path.join(extensionPath, name), 'utf8');
        } catch (e) { /* 換下一個檔名 */ }
    }
    return '';
}

module.exports = { parseChangelog, sectionsBetween, summaryOf, renderSections, readBundledChangelog, CHANGELOG_URL };
