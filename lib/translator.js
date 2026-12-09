const path = require('path');
const fs = require('fs');
const { LANGUAGES } = require('./i18n');
const { readPack, comparePack, describePack } = require('./pack');

/**
 * 把原始碼裡的 \uXXXX 跳脫還原成字元。
 *
 * Claude Code 2.1.340 起的 index.js 與 extension.js 只輸出 ASCII，「…」「’」「·」、不換行空格等
 * 全部寫成 … 這類跳脫；規則都是對著實際字元寫的，不先還原就全部對不上。
 * 在字串、樣板字串、正規表達式字面值裡，跳脫與實際字元的意義完全相同，所以還原不改變程式行為。
 *
 * 刻意不還原：
 * - 反斜線本身被跳脫的（\\u2026 是字面文字，前面的反斜線數為奇數才是真的跳脫）
 * - U+00A0 以下（ASCII 與控制字元，其中有正規表達式的特殊字元）
 * - U+2028／U+2029（放進正規表達式字面值會被當成換行，造成語法錯誤）
 * - 落單的代理字元（成對的高低代理才還原成一個字元）
 * 沒有跳脫的內容原樣傳回，因此對舊版與已還原的內容重複呼叫都不會有變化。
 */
function decodeUnicodeEscapes(src) {
    if (typeof src !== 'string' || src.indexOf('\\u') < 0) return src;
    const re = /\\u([0-9a-fA-F]{4})/g;
    let out = '', last = 0, m;
    while ((m = re.exec(src))) {
        const i = m.index;
        let k = i - 1, n = 0;
        while (k >= 0 && src.charCodeAt(k) === 92) { n++; k--; }
        if (n % 2 === 1) continue;
        const code = parseInt(m[1], 16);
        let ch, len = 6;
        if (code >= 0xD800 && code <= 0xDBFF) {
            const lo = /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(src.slice(i + 6, i + 12));
            if (!lo) continue;
            ch = String.fromCharCode(code, parseInt(lo[1], 16));
            len = 12;
        } else if (code < 0xA0 || code >= 0xDC00 && code <= 0xDFFF || code === 0x2028 || code === 0x2029) {
            continue;
        } else {
            ch = String.fromCharCode(code);
        }
        out += src.slice(last, i) + ch;
        last = i + len;
        re.lastIndex = last;
    }
    return last === 0 ? src : out + src.slice(last);
}

/**
 * 翻譯引擎：依目前生效語言載入對應規則檔（zh-TW.json / zh-CN.json），
 * 套用三階段替換（前置 → 內建 → 後置）。
 *
 * 規則檔有兩個來源：隨擴充功能打包的內建版，以及線上更新後存在 globalStorage 的快取版。
 * 兩者取較新者，因此翻譯包可以獨立於 VSIX 更新。
 */
class Translator {
    constructor(config) {
        this.config = config;
        this.rulesCache = {}; // { 'zh-TW': {...}, 'zh-CN': {...} }
        this.packSource = {};  // { 'zh-TW': 'bundled' | 'remote' }
        this.cacheDir = null;  // 由 extension.js 於啟用時注入（globalStorage 內的翻譯包目錄）
    }

    /** 設定線上更新快取目錄；變更時清空已載入的規則 */
    setCacheDir(dir) {
        if (this.cacheDir === dir) return;
        this.cacheDir = dir;
        this.invalidate();
    }

    /** 清掉已載入的規則，下次使用時重新選版 */
    invalidate() {
        this.rulesCache = {};
        this.packSource = {};
    }

    /** 載入指定語言的規則：內建版與線上快取版取較新者（含快取） */
    loadRules(lang) {
        if (this.rulesCache[lang]) return this.rulesCache[lang];

        const meta = LANGUAGES[lang] || LANGUAGES['zh-TW'];
        const fallback = { version: '', locale: lang, translations: [] };
        let chosen = null;
        let source = 'bundled';

        const bundled = readPack(path.join(__dirname, '..', 'translations', meta.file), lang);
        if (!bundled) console.warn('找不到（或無法解析）內建翻譯規則檔：', meta.file);

        const cached = this.cacheDir ? readPack(path.join(this.cacheDir, meta.file), lang) : null;
        if (cached && comparePack(cached, bundled) > 0) {
            chosen = cached;
            source = 'remote';
        } else {
            chosen = bundled;
        }

        this.rulesCache[lang] = chosen || fallback;
        this.packSource[lang] = chosen ? source : 'bundled';
        console.log(
            `已載入 ${lang} 翻譯規則（${this.packSource[lang] === 'remote' ? '線上更新' : '內建'} ${describePack(chosen)}），共`,
            this.rulesCache[lang].translations.length, '條'
        );
        return this.rulesCache[lang];
    }

    /** 目前語言的規則來源：'bundled'（內建）或 'remote'（線上更新） */
    getPackSource() {
        const lang = this.config.getEffectiveLanguage();
        this.loadRules(lang);
        return this.packSource[lang] || 'bundled';
    }

    /** 目前生效語言的內建規則 */
    getCurrentRules() {
        return this.loadRules(this.config.getEffectiveLanguage());
    }

    /** 目前語言翻譯包的可讀版本（版本 + 日期） */
    getPackVersion() {
        return describePack(this.getCurrentRules());
    }

    /**
     * 目前語言翻譯包的簽章：語言 + 版本 + 更新日期 + 條數。
     * 只要翻譯包有任何更新（版本號、日期或條數改變），簽章即不同，
     * 供啟動時判斷「翻譯包是否已更新、需重新套用」。
     *
     * 刻意不含來源（內建／線上更新）：同一個版本不論從哪裡載入，產出的譯文都一樣。
     * 以前把來源也算進去，VSIX 升到跟線上包同版時來源會從 remote 變回 bundled，
     * 簽章跟著變、每次啟動都判定成「翻譯包更新了」而強制重套。
     */
    getSignature() {
        const r = this.getCurrentRules();
        return `${r.locale || ''}@${r.version || ''}#${r.updatedAt || ''}`
            + `~${(r.translations || []).length}+${this.getHostCount()}`;
    }

    /**
     * 目前語言的「刻意不翻」清單。
     *
     * 掃描器分不出「還沒翻」與「決定不翻」——鍵碼表、SQL 關鍵字、工具識別字這些
     * 判讀過後確定不該翻的字串，每次掃描都會照列，把真正需要處理的訊號洗掉。
     * 清單放在翻譯包而非程式碼裡，是為了跟著熱更新走，日後增減不必重發 VSIX。
     */
    getScanIgnore() {
        const list = this.getCurrentRules().scanIgnore;
        return new Set(Array.isArray(list) ? list : []);
    }

    /** 內建規則條數（供狀態顯示） */
    getBuiltInCount() {
        return this.getCurrentRules().translations.length;
    }

    /** 目前語言的擴充主程式規則（舊翻譯包沒有這個欄位，回傳空陣列） */
    getHostRules() {
        const rules = this.getCurrentRules();
        return Array.isArray(rules.hostTranslations) ? rules.hostTranslations : [];
    }

    /** 主程式規則條數（供狀態顯示） */
    getHostCount() {
        return this.getHostRules().length;
    }

    /**
     * 套用擴充主程式（extension.js）的翻譯。
     *
     * 這裡刻意不吃使用者的 pre/postTranslationRules——那兩組是為對話畫面寫的，
     * 一旦誤中主程式的程式碼就會讓 Claude Code 整個無法啟用，風險不對等。
     */
    async translateHost(content) {
        const rules = this.getHostRules();
        if (rules.length === 0) return content;
        content = decodeUnicodeEscapes(content);
        const before = content.length;
        content = this.applyRules(content, rules);
        console.log('主程式翻譯完成，檔案大小變化：', before, '->', content.length);
        return content;
    }

    /** 套用三階段翻譯（以目前生效語言為準） */
    async translate(content) {
        const originalLength = content.length;
        content = decodeUnicodeEscapes(content);

        // 階段 1：前置規則（使用者自訂，最優先）
        const preRules = this.config.get('preTranslationRules') || [];
        if (preRules.length > 0) {
            content = this.applyRules(content, preRules);
        }

        // 階段 2：內建規則（依語言）
        const builtInRules = this.getCurrentRules();
        if (builtInRules.translations && builtInRules.translations.length > 0) {
            content = this.applyRules(content, builtInRules.translations);
        }

        // 階段 3：後置規則（使用者自訂，最後覆蓋）
        const postRules = this.config.get('postTranslationRules') || [];
        if (postRules.length > 0) {
            content = this.applyRules(content, postRules);
        }

        console.log('翻譯完成，檔案大小變化：', originalLength, '->', content.length);
        return content;
    }

    /** 套用一組翻譯規則 */
    applyRules(content, rules) {
        for (const rule of rules) {
            if (!rule || !rule.original || !rule.chinese) continue;
            try {
                if (rule.regex) {
                    const flags = rule.flags || 'g';
                    const regex = new RegExp(rule.original, flags);
                    content = content.replace(regex, rule.chinese);
                } else if (rule.replaceAll === false) {
                    content = content.replace(rule.original, rule.chinese);
                } else {
                    content = content.replaceAll(rule.original, rule.chinese);
                }
            } catch (error) {
                console.warn('套用規則出錯：', rule, error);
            }
        }
        return content;
    }
}

module.exports = Translator;
module.exports.decodeUnicodeEscapes = decodeUnicodeEscapes;
