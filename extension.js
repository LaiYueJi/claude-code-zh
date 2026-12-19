const vscode = require('vscode');
const fs = require('fs');
const vm = require('vm');
const Locator = require('./lib/locator');
const Translator = require('./lib/translator');
const BackupManager = require('./lib/backup');
const ConfigManager = require('./lib/config');
const { LANGUAGES, ALL_MARKERS, getStrings } = require('./lib/i18n');
const { Updater, RELEASE_PAGE, MARKETPLACE_PAGE } = require('./lib/updater');
const { sectionsBetween, summaryOf, renderSections, readBundledChangelog, CHANGELOG_URL } = require('./lib/changelog');
const { compareVersion } = require('./lib/pack');
const path = require('path');

// globalState 鍵
const KEY_RESTORED = 'manuallyRestored';   // 使用者手動還原成原版 → 不再自動套用
const KEY_LAST_VERSION = 'lastClaudeVersion';
const KEY_LAST_TRANSLATION = 'lastTranslationSignature'; // 上次套用的翻譯包簽章
const KEY_DEAD_RULES = 'deadRules';        // 上次掃描時已對不上的規則（用來只回報「新增的」）
const KEY_SEEN_UNTRANSLATED = 'seenUntranslated'; // 上次掃描時已知的漏翻字串（同樣只回報「新增的」）
const KEY_LAST_UPDATE_CHECK = 'lastUpdateCheck';  // 上次線上檢查更新的時間戳
const KEY_SKIPPED_VERSION = 'skippedExtVersion';  // 使用者選擇略過的擴充功能版本
const KEY_LAST_AUTO_RELOAD = 'lastAutoReload';    // 上次自動重載介面的時間戳（防無限重載）
const KEY_OWN_VERSION = 'lastOwnVersion';         // 上次啟動時本擴充功能的版本（偵測市集自動更新）
const KEY_CHANGELOG_SEEN = 'changelogShownFor';   // 已經用通知告知過的最新版本（同一版只通知一次）
// ── 擴充主程式（extension.js）翻譯的狀態 ──
// 改壞主程式會讓 Claude Code 整個無法啟用，所以寫入前後都要留下痕跡：
// PENDING 記著「這次改寫還沒驗證過」，下次啟動時確認 Claude Code 能不能啟用；
// DISABLED 記著「哪個 Claude Code 版本失敗過」，避免壞掉→還原→再壞掉的無限輪迴。
const KEY_HOST_PENDING = 'hostPatchPending';
const KEY_HOST_DISABLED = 'hostPatchDisabledFor';

// 自動檢查更新的最小間隔：開太頻繁沒有意義（翻譯包大約隨 Claude 改版才會動）
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

// 兩次「自動重載介面」之間的最短間隔。自動重載有 Claude 分頁時走的是重新載入視窗，
// 重載後本擴充又會啟動一次；萬一某個判斷出錯，就會變成無限重開。這道閘門是最後的保險。
const AUTO_RELOAD_GUARD_MS = 60 * 1000;

// 偵測未翻譯字串時要掃描的介面屬性（比對「prop:值」）
// children 於 2.3.0 納入：側邊提問面板整區文案都寫成 children:"文字"，舊版掃描一條都看不到。
const LITERAL_PROPS = ['title', 'placeholder', 'aria-label', 'ariaLabel', 'label', 'tooltip', 'heading', 'subheading', 'children', 'name'];
// name 於 2.4.16 納入：對話階段清單的分組標題寫成 name:"Archived sessions"，掛在其他屬性上的掃描一條都看不到。
// 代價是 Monaco 與 markdown 的內部識別字（blockQuote、cmd.id…）也掛在 name 上，因此 name 的值必須是詞組（含空白）才算文案。
const PHRASE_ONLY_PROPS = new Set(['name', 'description']);
// 變數參照掃描（prop:變數名）額外納入 description：
// Monaco 內嵌大量 description:"色彩說明…" 字面值會造成洪水，故 description 僅用於變數參照，靠片語過濾把關。
const VAR_PROPS = LITERAL_PROPS.concat('description');
// description 字面值於 2.4.46 起也掃：模式選單與命令選單的說明都寫成 description:"…"，
// 不掃就一條都看不到（模式選單 6 條說明因此漏翻了很多版）。
// Claude Code 2.1.332 起 Monaco 拆到 monaco.js，index.js 不再有那批色彩說明；
// 仍內嵌 Monaco 的舊版（檔內有 editorWorkerService）照舊不掃，以免洪水。
const DESC_PROP = 'description';
const MONACO_MARK = 'editorWorkerService';
// 會把文案直接當引數傳進去的介面函式：showNotification(`…`) 這類寫法不掛在屬性上，
// 只認 prop: 一律看不到（2.1.229 的意見回饋提示即是如此）。
const UI_CALLS = ['showNotification'];
// 已知非 Claude（多為內嵌 Monaco 編輯器）之誤判，掃描時略過
const SCAN_IGNORE = new Set(['Find and Replace', 'Start Linked Editing', 'editorWorkerService', 'Go to Line/Column', 'diagnosticSubtitle']);

// ── 樣板字串掃描參數 ────────────────────────────────
// Claude 有不少介面文案是 template literal（`… ${變數} …`），不符合 prop:"字面值" 樣式，
// 前兩階段一律抓不到。2.1.220 把「訊息被標記」對話框整段改成樣板字串即是一例：
// 畫面上明明是英文，掃描卻回報 0 漏翻。
const TPL_MIN_WORDS = 4;        // 至少幾個英文單字才視為文案
const TPL_LOCALITY = 3000;      // 「鄰近是否有中文」的前後取樣範圍（字元）
const TPL_LOCALITY_CJK = 20;    // 取樣範圍內至少要有幾個中文字

// ── 屬性值掃描參數（2.3.0 新增）──────────────────────
// 屬性值往後取樣的長度：children 陣列可能包住整個子元件，取太短會漏掉排在後面的文字。
const PROP_VALUE_WINDOW = 600;
// 掛在介面屬性上的樣板字串，門檻放寬到 1 個英文單字：
// `Collapse ${群組名}` 只有一個單字，但既然寫在 title 上就必定是使用者看得到的文案。
const TPL_PROP_MIN_WORDS = 1;
// 內部診斷訊息（throw new Error(`…`)、console.warn(`…`)）不是使用者看得到的文案
const TPL_DIAGNOSTIC_CTX = /(?:throw|Error|TypeError|RangeError|console\.\w+|assert\w*|warn|reject)\s*\(?\s*$/;
// 少數躲過上述條件的 Monaco 內部訊息，直接列為已知誤判
const TPL_IGNORE = [/^Invalid value for key /, /^Missing \$\{\w+\} property in key$/, /^Pattern length exceeds max of /];
const RE_CJK = /[一-鿿]/;
const RE_CJK_G = /[一-鿿]/g;

let statusBarItem = null;
let outputChannel = null;
let extContext = null;
// 最近一次掃描結果（供「跳到字串」使用）
let lastScan = { list: [], filePath: null };
// 檔案已寫入新翻譯，但 Claude 的 webview 仍是套用前載入的那份（畫面還是英文）。
// Claude 的三個 webview 檢視與編輯器面板全都是 retainContextWhenHidden，
// 隱藏再顯示不會重建，因此非得重載 webview 或重新載入視窗才看得到改動。
let webviewStale = false;

/** 取得目前生效語言的 UI 字串包 */
function S(config) {
    return getStrings(config.getEffectiveLanguage());
}

/** 從檔案內容判斷目前已套用哪一種語言（找不到回傳 null） */
function detectAppliedLanguage(content) {
    for (const [id, meta] of Object.entries(LANGUAGES)) {
        if (meta.markers.some(m => content.includes(m))) return id;
    }
    return null;
}

/**
 * 擴充功能啟用
 */
async function activate(context) {
    console.log('Claude Code 中文化擴充功能已啟用');
    extContext = context;
    // 稍後的自動套用會改寫這個簽章，先記下來：舊版沒記錄擴充功能版本，要靠它得知更新前是哪一版
    const prevSignature = context.globalState.get(KEY_LAST_TRANSLATION);

    const config = new ConfigManager();
    const locator = new Locator(config);
    const backup = new BackupManager(config);
    const translator = new Translator(config);
    const updater = new Updater(config, context);
    // 線上更新的翻譯包存在 globalStorage；比內建版新時由 Translator 自動改用
    translator.setCacheDir(updater.getCacheDir());
    pretranslateDeps = { locator, translator, backup, config };
    watchClaudeUpdates(context, config);

    outputChannel = vscode.window.createOutputChannel(S(config).outputChannel);
    context.subscriptions.push(outputChannel);

    // ── 狀態列按鈕 ─────────────────────────────
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = 'claudeCodeZh.showMenu';
    context.subscriptions.push(statusBarItem);
    updateStatusBar(locator, backup, translator, config);
    if (config.get('showStatusBar') !== false) statusBarItem.show();

    // ── 註冊指令 ───────────────────────────────
    const register = (id, fn) =>
        context.subscriptions.push(vscode.commands.registerCommand(id, fn));

    register('claudeCodeZh.showMenu', () => showQuickMenu(locator, translator, backup, config));

    // 這兩處都要 await：套用後可能立刻重新載入視窗，沒寫進去的話「還原」狀態會留著，
    // 下次啟動就不會自動套用了。
    register('claudeCodeZh.applyTranslation', async () => {
        await context.globalState.update(KEY_RESTORED, false); // 使用者主動套用 → 解除「還原」狀態
        await applyTranslation(locator, translator, backup, config);
        updateStatusBar(locator, backup, translator, config);
    });

    register('claudeCodeZh.reloadTranslation', async () => {
        await context.globalState.update(KEY_RESTORED, false);
        await applyTranslation(locator, translator, backup, config, false, true);
        updateStatusBar(locator, backup, translator, config);
    });

    register('claudeCodeZh.reloadClaudeUi', () =>
        reloadClaudeUi(locator, translator, backup, config));

    register('claudeCodeZh.restoreOriginal', async () => {
        await restoreOriginal(locator, backup, config);
        updateStatusBar(locator, backup, translator, config);
    });

    register('claudeCodeZh.switchLanguage', () => switchLanguage(config));

    register('claudeCodeZh.openConfig', () =>
        vscode.commands.executeCommand('workbench.action.openSettings', 'claudeCodeZh'));

    register('claudeCodeZh.openCommandPalette', () =>
        vscode.commands.executeCommand('workbench.action.quickOpen', '>Claude Code 中文化: '));

    register('claudeCodeZh.reloadWindow', () =>
        vscode.commands.executeCommand('workbench.action.reloadWindow'));

    register('claudeCodeZh.showStatus', () => showStatusInfo(locator, backup, translator, config));

    register('claudeCodeZh.scanUntranslated', () =>
        scanUntranslated(locator, translator, backup, config, false));

    register('claudeCodeZh.viewUntranslatedList', () =>
        viewUntranslatedList(locator, translator, backup, config));

    register('claudeCodeZh.gotoUntranslated', () =>
        gotoUntranslated(locator, translator, backup, config));

    register('claudeCodeZh.checkUpdate', () =>
        checkUpdates(updater, locator, translator, backup, config, false));

    register('claudeCodeZh.resetTranslationPack', () =>
        resetTranslationPack(updater, locator, translator, backup, config));

    register('claudeCodeZh.showChangelog', () => {
        const own = getOwnVersion(), pack = translator.getPackVersion();
        return showChangelog(updater, config, '', pack && compareVersion(pack, own) > 0 ? pack : own);
    });

    // 主程式翻譯壞掉被自動停用後，用這個指令解除停用再試一次
    register('claudeCodeZh.retryHostTranslation', async () => {
        const s = S(config);
        await context.globalState.update(KEY_HOST_DISABLED, undefined);
        const ok = await applyHostTranslation(locator, translator, backup, config);
        const choice = await vscode.window.showInformationMessage(
            s.hostRetryArmed, s.btnReloadNow, s.btnLater);
        if (choice === s.btnReloadNow) vscode.commands.executeCommand('workbench.action.reloadWindow');
        return ok;
    });

    // ── 監聽 Claude Code 安裝/更新 → 自動重新套用並掃描新字串 ──
    context.subscriptions.push(vscode.extensions.onDidChange(async () => {
        const claudeExt = vscode.extensions.getExtension(
            config.get('claudeCodeExtensionId') || 'Anthropic.claude-code'
        );
        if (!claudeExt) return;
        schedulePretranslate();
        if (config.get('autoApplyOnUpdate') && !context.globalState.get(KEY_RESTORED)) {
            setTimeout(async () => {
                const applied = await applyTranslation(locator, translator, backup, config, true, true);
                updateStatusBar(locator, backup, translator, config);
                await checkVersionChange(locator, translator, backup, config);
                if (applied) await offerUiReload(locator, translator, backup, config);
            }, 1500);
        }
    }));

    // ── 監聽本擴充功能設定變更（切換狀態列顯示、語言變更即重新套用） ──
    context.subscriptions.push(config.onDidChange((all, event) => {
        if (all.showStatusBar === false) statusBarItem.hide();
        else statusBarItem.show();

        if (config.affectsLanguage(event) && !context.globalState.get(KEY_RESTORED)) {
            // 語言設定變更 → 以新語言重新套用（讀取原始英文備份為基底）
            applyTranslation(locator, translator, backup, config, false, true)
                .then(() => updateStatusBar(locator, backup, translator, config));
        } else {
            updateStatusBar(locator, backup, translator, config);
        }
    }));

    // ── 啟動時自動套用（除非使用者已手動還原成原版） ──
    if (config.get('autoApplyOnStartup') && !context.globalState.get(KEY_RESTORED)) {
        setTimeout(async () => {
            // 先驗上一輪的主程式改寫有沒有把 Claude Code 弄壞，再動這一輪——
            // 順序反了會把上次的證據覆蓋掉，壞掉就永遠查不出來。
            await verifyHostPatch(locator, backup, config);
            // 翻譯包簽章（語言＋版本＋日期＋條數＋來源）有變 → 強制重新套用，讓更新後的翻譯生效
            const packChanged = context.globalState.get(KEY_LAST_TRANSLATION) !== translator.getSignature();
            const applied = await applyTranslation(locator, translator, backup, config, true, packChanged);
            // 主程式的文字由 VS Code 直接顯示，不必重載 webview，下次視窗重新載入就生效
            await applyHostTranslation(locator, translator, backup, config);
            // 上次執行期間已下載、還沒翻到的新版（例如剛裝上這個功能，或下載時沒在監看）
            schedulePretranslate(0);
            updateStatusBar(locator, backup, translator, config);
            await checkVersionChange(locator, translator, backup, config);
            // 這一刻才寫入檔案 → 視窗還原時載入的 Claude 介面必定還是套用前那份
            if (applied) await offerUiReload(locator, translator, backup, config);
        }, 2000);
    }

    // ── 啟動後：擴充功能本身更新過就告知更新內容，再靜默檢查線上更新（翻譯包／擴充功能新版） ──
    // 順序不能反：先記下「這一版已通知」，線上翻譯包若是同一版就不會再跳一次
    setTimeout(async () => {
        await notifyOwnUpdate(updater, config, prevSignature).catch(e => console.error(e));
        checkUpdates(updater, locator, translator, backup, config, true).catch(e => console.error(e));
    }, 8000);
}

/**
 * 線上檢查更新：翻譯包 + 擴充功能新版。
 *
 * 翻譯包是重點——Claude 每次改版造成的漏翻，只要作者更新了 translations/*.json，
 * 使用者這邊就能直接拿到，不必重裝 VSIX。
 *
 * @param {boolean} quiet 由啟動流程呼叫時為 true：受檢查間隔節流，且沒有更新時不打擾
 */
async function checkUpdates(updater, locator, translator, backup, config, quiet) {
    const s = S(config);
    if (!extContext) return;

    const wantPack = config.get('autoUpdateTranslations') !== false;
    const wantExt = config.get('checkExtensionUpdate') !== false;
    if (quiet && !wantPack && !wantExt) return;

    if (quiet) {
        const last = extContext.globalState.get(KEY_LAST_UPDATE_CHECK) || 0;
        if (Date.now() - last < UPDATE_CHECK_INTERVAL_MS) return;
        await extContext.globalState.update(KEY_LAST_UPDATE_CHECK, Date.now());
    }

    // ── 翻譯包 ──────────────────────────────
    if (wantPack || !quiet) {
        const lang = config.getEffectiveLanguage();
        try {
            const current = translator.getCurrentRules();
            const result = await updater.updateTranslationPack(lang, current);
            if (result.updated) {
                translator.invalidate();          // 下次載入即改用新翻譯包
                // 立刻重新套用，讓使用者重新載入視窗後直接看到新翻譯
                if (!extContext.globalState.get(KEY_RESTORED)) {
                    await applyTranslation(locator, translator, backup, config, true, true);
                    updateStatusBar(locator, backup, translator, config);
                }
                await extContext.globalState.update(KEY_CHANGELOG_SEEN, result.to);
                const summary = await changelogSummary(updater, config, result.to);
                const msg = s.updPackUpdated(result.from, result.to, summary);
                let choice = await vscode.window.showInformationMessage(msg, s.btnReloadNow, s.btnViewChanges, s.btnLater);
                if (choice === s.btnViewChanges) {
                    // 看完更新內容仍要重新載入才會生效，所以再問一次
                    await showChangelog(updater, config, result.from, result.to);
                    choice = await vscode.window.showInformationMessage(msg, s.btnReloadNow, s.btnLater);
                }
                if (choice === s.btnReloadNow) vscode.commands.executeCommand('workbench.action.reloadWindow');
            } else if (!quiet) {
                vscode.window.showInformationMessage(s.updPackLatest(translator.getPackVersion()));
            }
        } catch (e) {
            if (!quiet) vscode.window.showWarningMessage(s.updPackFailed(e.message));
            else console.warn('翻譯包線上更新失敗：', e.message);
        }
    }

    // ── 擴充功能新版 ─────────────────────────
    // 從市集裝的話，VS Code 自己就會更新擴充功能，這裡再去問 GitHub 只會重複提醒；
    // 手動檢查時仍然回報，但不提供「下載並安裝 VSIX」——那會把安裝來源換成 VSIX，反而斷掉自動更新。
    const fromGallery = getInstallSource() === 'gallery';
    if ((wantExt || !quiet) && !(quiet && fromGallery)) {
        try {
            const currentVersion = getOwnVersion();
            const info = await updater.checkExtensionUpdate(currentVersion);
            if (!info) {
                if (!quiet) vscode.window.showInformationMessage(s.updExtLatest(currentVersion));
                return;
            }
            if (quiet && extContext.globalState.get(KEY_SKIPPED_VERSION) === info.version) return;

            const buttons = fromGallery
                ? [s.updBtnOpenMarketplace, s.updBtnOpenPage, s.updBtnSkip]
                : info.vsixUrl
                    ? [s.updBtnInstall, s.updBtnOpenPage, s.updBtnSkip]
                    : [s.updBtnOpenPage, s.updBtnSkip];
            const choice = await vscode.window.showInformationMessage(
                fromGallery ? s.updExtFoundGallery(currentVersion, info.version) : s.updExtFound(currentVersion, info.version),
                ...buttons);

            if (choice === s.updBtnSkip) {
                await extContext.globalState.update(KEY_SKIPPED_VERSION, info.version);
            } else if (choice === s.updBtnOpenMarketplace) {
                vscode.env.openExternal(vscode.Uri.parse(MARKETPLACE_PAGE));
            } else if (choice === s.updBtnOpenPage) {
                vscode.env.openExternal(vscode.Uri.parse(info.pageUrl || RELEASE_PAGE));
            } else if (choice === s.updBtnInstall) {
                await installExtensionUpdate(updater, info, config);
            }
        } catch (e) {
            if (!quiet) vscode.window.showWarningMessage(s.updExtFailed(e.message));
            else console.warn('檢查擴充功能新版失敗：', e.message);
        }
    }
}

/** 下載並安裝新版 VSIX；失敗時退回開啟 Release 頁面讓使用者手動處理 */
async function installExtensionUpdate(updater, info, config) {
    const s = S(config);
    try {
        const vsixPath = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: s.updDownloading(info.version) },
            () => updater.downloadVsix(info)
        );
        // installExtension 接受 VSIX 的 Uri（等同「從 VSIX 安裝…」）。
        // 這道指令並非正式公開 API，因此失敗時一律退回手動流程。
        await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(vsixPath));
        const choice = await vscode.window.showInformationMessage(
            s.updInstalled(info.version), s.btnReloadNow, s.btnLater);
        if (choice === s.btnReloadNow) vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch (e) {
        vscode.window.showWarningMessage(s.updInstallFailed(e.message));
        vscode.env.openExternal(vscode.Uri.parse(info.pageUrl || RELEASE_PAGE));
    }
}

/** 清除線上翻譯包快取，回到內建版本 */
async function resetTranslationPack(updater, locator, translator, backup, config) {
    const s = S(config);
    if (translator.getPackSource() !== 'remote') {
        vscode.window.showInformationMessage(s.updPackResetNone);
        return;
    }
    updater.clearCache();
    translator.invalidate();
    if (extContext && !extContext.globalState.get(KEY_RESTORED)) {
        await applyTranslation(locator, translator, backup, config, true, true);
        updateStatusBar(locator, backup, translator, config);
    }
    const choice = await vscode.window.showInformationMessage(s.updPackReset, s.btnReloadNow, s.btnLater);
    if (choice === s.btnReloadNow) vscode.commands.executeCommand('workbench.action.reloadWindow');
}

// ── 更新內容（CHANGELOG） ─────────────────────────────
// 線上下載的那份放在記憶體裡，同一次啟動內按「查看更新內容」不必再下載一次
let remoteChangelog = null;

/**
 * 取得含有指定版本的 CHANGELOG：內建那份有就直接用，沒有（翻譯包線上更新到較新版）才上網抓。
 * 抓不到時回傳內建那份（可能沒有該版本）。
 */
async function loadChangelog(updater, version) {
    const bundled = readBundledChangelog(extContext.extensionPath);
    if (sectionsBetween(bundled, '', version).length) return bundled;
    if (!remoteChangelog) remoteChangelog = await updater.fetchChangelog();
    return remoteChangelog;
}

/** 通知用的一行摘要；更新紀錄只有繁體版，簡體介面不放摘要 */
async function changelogSummary(updater, config, version) {
    if (config.getEffectiveLanguage() !== 'zh-TW') return '';
    try {
        return summaryOf(sectionsBetween(await loadChangelog(updater, version), '', version)[0]);
    } catch (e) {
        return '';
    }
}

/** 用 Markdown 預覽顯示 from（不含）到 to（含）的更新內容；取不到就開 GitHub 上的更新紀錄 */
async function showChangelog(updater, config, from, to) {
    const s = S(config);
    let sections = [];
    try {
        sections = sectionsBetween(await loadChangelog(updater, to), from, to);
        if (!sections.length) throw new Error(`CHANGELOG 沒有 ${to}`);
    } catch (e) {
        vscode.window.showWarningMessage(s.changelogFailed(e.message));
        vscode.env.openExternal(vscode.Uri.parse(CHANGELOG_URL));
        return;
    }
    const ranged = from && compareVersion(from, to) < 0;
    const md = renderSections(sections, {
        title: s.changelogTitle(ranged ? from : '', to),
        note: s.changelogNote,
        moreLabel: s.changelogMore,
    });
    const dir = extContext.globalStorageUri.fsPath;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'changelog-view.md');
    fs.writeFileSync(file, md, 'utf8');
    const uri = vscode.Uri.file(file);
    try {
        await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch (e) {
        // 內建 Markdown 擴充功能被停用時退回直接開檔
        await vscode.window.showTextDocument(uri, { preview: true });
    }
}

/**
 * 擴充功能本身更新過（通常是市集自動更新，VS Code 不會提示）→ 通知一次並提供「查看更新內容」。
 * 第一次安裝、降版、或同一版已經由線上翻譯包更新通知過，都不再通知。
 */
async function notifyOwnUpdate(updater, config, prevSignature) {
    const cur = getOwnVersion();
    let prev = extContext.globalState.get(KEY_OWN_VERSION);
    if (prev === cur) return;
    await extContext.globalState.update(KEY_OWN_VERSION, cur);
    // 2.4.47 以前沒記錄擴充功能版本：改從上次套用的翻譯包簽章（語言@版本#…）取得
    if (!prev) prev = (/@(\d+(?:\.\d+)*)#/.exec(prevSignature || '') || [])[1];
    if (!prev || compareVersion(cur, prev) <= 0) return;
    if (config.get('showChangelogOnUpdate') === false) return;
    const seen = extContext.globalState.get(KEY_CHANGELOG_SEEN);
    if (seen && compareVersion(seen, cur) >= 0) return;
    await extContext.globalState.update(KEY_CHANGELOG_SEEN, cur);

    const s = S(config);
    const from = seen && compareVersion(seen, prev) > 0 ? seen : prev;
    const summary = await changelogSummary(updater, config, cur);
    // 不 await 使用者的選擇：通知可能一直掛著，不能卡住後面的線上更新檢查
    vscode.window.showInformationMessage(s.updExtUpdated(prev, cur, summary), s.btnViewChanges).then(choice => {
        if (choice === s.btnViewChanges) showChangelog(updater, config, from, cur).catch(e => console.error(e));
    });
}

/** 本擴充功能自身在 VS Code 中的擴充功能物件 */
function getOwnExtension() {
    return (extContext && extContext.extension) || vscode.extensions.getExtension('LaiYueJi.claude-code-zh');
}

/**
 * 判斷本擴充功能是怎麼裝上來的：`gallery`（市集）／`vsix`（手動安裝）／`unknown`。
 *
 * VS Code 會把安裝來源寫進擴充功能 package.json 的 `__metadata`：市集安裝帶有 `publisherId`
 * 與 `id`（GUID），較新的版本另有 `source` 欄位；手動安裝的 VSIX 沒有 publisherId。
 * 判不出來時回 `unknown`，呼叫端一律當成 VSIX 處理——寧可多提醒一次，也不要讓人漏掉更新。
 */
function getInstallSource() {
    const meta = getOwnExtension()?.packageJSON?.__metadata;
    if (!meta) return 'unknown';
    if (meta.source === 'gallery') return 'gallery';
    if (meta.source === 'vsix' || meta.source === 'resource') return 'vsix';
    if (meta.publisherId || meta.id) return 'gallery';
    return 'unknown';
}

/** 本擴充功能自身的版本號 */
function getOwnVersion() {
    const ext = getOwnExtension();
    if (ext && ext.packageJSON && ext.packageJSON.version) return ext.packageJSON.version;
    try {
        return require('./package.json').version;
    } catch (e) {
        return '0.0.0';
    }
}

/**
 * 狀態列快速指令選單
 */
async function showQuickMenu(locator, translator, backup, config) {
    const s = S(config);
    const state = await getState(locator, backup);
    const statusText = state.translated
        ? s.menuStateTranslated
        : (state.hasFile ? s.menuStateOriginal : s.menuStateNotFound);

    const reloadUi = { label: s.menuReloadUiLabel, description: s.menuReloadUiDesc, cmd: 'claudeCodeZh.reloadClaudeUi' };
    const items = [
        // 介面尚未重載（畫面還是套用前的內容）時排到第一項，這時它才是使用者要找的東西
        ...(webviewStale ? [reloadUi] : []),
        { label: s.menuApplyLabel, description: s.menuApplyDesc, cmd: 'claudeCodeZh.applyTranslation' },
        { label: s.menuReloadLabel, description: s.menuReloadDesc, cmd: 'claudeCodeZh.reloadTranslation' },
        ...(webviewStale ? [] : [reloadUi]),
        { label: s.menuRestoreLabel, description: s.menuRestoreDesc, cmd: 'claudeCodeZh.restoreOriginal' },
        { label: s.menuSwitchLabel, description: s.menuSwitchDesc, cmd: 'claudeCodeZh.switchLanguage' },
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: s.menuScanLabel, description: s.menuScanDesc, cmd: 'claudeCodeZh.scanUntranslated' },
        { label: s.menuViewListLabel, description: s.menuViewListDesc, cmd: 'claudeCodeZh.viewUntranslatedList' },
        { label: s.menuGotoLabel, description: s.menuGotoDesc, cmd: 'claudeCodeZh.gotoUntranslated' },
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: s.menuCheckUpdateLabel, description: s.menuCheckUpdateDesc, cmd: 'claudeCodeZh.checkUpdate' },
        { label: s.menuResetPackLabel, description: s.menuResetPackDesc, cmd: 'claudeCodeZh.resetTranslationPack' },
        { label: s.menuChangelogLabel, description: s.menuChangelogDesc, cmd: 'claudeCodeZh.showChangelog' },
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: s.menuPaletteLabel, description: s.menuPaletteDesc, cmd: 'claudeCodeZh.openCommandPalette' },
        { label: s.menuConfigLabel, description: s.menuConfigDesc, cmd: 'claudeCodeZh.openConfig' },
        { label: s.menuStatusLabel, description: s.menuStatusDesc, cmd: 'claudeCodeZh.showStatus' },
        { label: s.menuReloadWindowLabel, description: s.menuReloadWindowDesc, cmd: 'claudeCodeZh.reloadWindow' },
    ];

    const pick = await vscode.window.showQuickPick(items, {
        title: s.menuTitle,
        placeHolder: statusText + s.menuPlaceholderSuffix
    });
    if (pick && pick.cmd) vscode.commands.executeCommand(pick.cmd);
}

/**
 * 取得目前套用狀態
 */
async function getState(locator, backup) {
    const claudePath = await locator.findClaudeCodeExtension();
    if (!claudePath) return { hasFile: false, translated: false, mainFilePath: null, appliedLang: null };
    const mainFilePath = locator.findMainFile(claudePath);
    if (!mainFilePath) return { hasFile: false, translated: false, mainFilePath: null, appliedLang: null };
    let translated = false;
    let appliedLang = null;
    try {
        const content = fs.readFileSync(mainFilePath, 'utf8');
        translated = ALL_MARKERS.some(m => content.includes(m));
        appliedLang = detectAppliedLanguage(content);
    } catch (e) { /* ignore */ }
    return { hasFile: true, translated, appliedLang, mainFilePath, hasBackup: backup.hasBackup(mainFilePath) };
}

/**
 * 更新狀態列文字與提示
 */
async function updateStatusBar(locator, backup, translator, config) {
    if (!statusBarItem) return;
    const s = S(config);
    const state = await getState(locator, backup);
    if (!state.hasFile) statusBarItem.text = s.sbNotFound;
    else if (state.translated && webviewStale) statusBarItem.text = s.sbStale;
    else if (state.translated) statusBarItem.text = s.sbTranslated;
    else statusBarItem.text = s.sbUntranslated;

    const version = locator.getClaudeCodeVersion();
    const effLang = config.getEffectiveLanguage();
    const meta = LANGUAGES[effLang] || LANGUAGES['zh-TW'];
    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = true;
    md.appendMarkdown(s.ttTitle);
    md.appendMarkdown(state.translated
        ? (webviewStale ? s.ttStateStale : s.ttStateTranslated)
        : s.ttStateOriginal);
    md.appendMarkdown(s.ttLanguage(meta.label));
    md.appendMarkdown(s.ttVersion(version));
    md.appendMarkdown(s.ttCount(translator.getBuiltInCount()));
    md.appendMarkdown(s.ttClickHint);
    statusBarItem.tooltip = md;
}

/**
 * 套用翻譯（一律以原始英文備份為基底，確保冪等、不疊加）
 */
async function applyTranslation(locator, translator, backup, config, silent = false, forceReapply = false) {
    const s = S(config);
    try {
        const claudePath = await locator.findClaudeCodeExtension();
        if (!claudePath) {
            if (!silent) vscode.window.showErrorMessage(s.errNoExt);
            return false;
        }
        const mainFilePath = locator.findMainFile(claudePath);
        if (!mainFilePath) {
            if (!silent) vscode.window.showErrorMessage(s.errNoFile);
            return false;
        }

        const hasExistingBackup = backup.hasBackup(mainFilePath);

        // 靜默且非強制：若「目前生效語言」已套用則略過（語言不同時仍會重新套用）
        if (silent && !forceReapply) {
            const content = fs.readFileSync(mainFilePath, 'utf8');
            const meta = config.getLanguageMeta();
            if (meta.markers.some(m => content.includes(m))) return false;
        }

        // 建立備份（原始英文）。若無備份，以目前檔案內容為基底建立。
        if (config.get('createBackup') !== false && !hasExistingBackup) {
            await backup.createBackup(mainFilePath);
        }

        // 以「乾淨的原始英文」為翻譯基底：優先讀取 .bak，確保不疊加、可自由切換語言
        let baseContent = backup.readBackup(mainFilePath);
        if (baseContent == null) baseContent = fs.readFileSync(mainFilePath, 'utf8');

        const translated = await translator.translate(baseContent);

        // 已下載、還沒啟用的 Claude Code 新版也用同一份翻譯包（和語言）翻好，重開後才不會又是英文
        schedulePretranslate();

        // 譯文與磁碟上的內容一模一樣 → 什麼都沒變，不必重寫也不必重載。
        // 強制重套（翻譯包簽章變了）常常落在這裡：簽章變了不代表產出會變。
        // 少了這道判斷，每次啟動都會「套用成功 → 自動重載視窗 → 再套用」無限輪迴。
        if (fs.readFileSync(mainFilePath, 'utf8') === translated) {
            if (extContext) await extContext.globalState.update(KEY_LAST_TRANSLATION, translator.getSignature());
            return false;
        }

        fs.writeFileSync(mainFilePath, translated, 'utf8');

        // 記錄本次套用的翻譯包簽章，供下次啟動判斷是否需因翻譯包更新而重新套用。
        // 一定要 await：後面可能立刻重新載入視窗，沒寫進去的話下次啟動又會判定成「包變了」。
        if (extContext) await extContext.globalState.update(KEY_LAST_TRANSLATION, translator.getSignature());

        // 寫入的是磁碟上的檔案，已載入的 webview 仍是舊內容 → 標記待重載
        webviewStale = true;

        if (config.get('showNotifications') !== false && !silent) {
            const choice = await vscode.window.showInformationMessage(
                s.applySuccess, s.btnReloadUi, s.btnReloadNow, s.btnLater
            );
            if (choice === s.btnReloadNow) vscode.commands.executeCommand('workbench.action.reloadWindow');
            else if (choice === s.btnReloadUi) await reloadWebviews(config);
        }
        return true;
    } catch (error) {
        if (!silent) vscode.window.showErrorMessage(s.errApplyFail(error.message));
        console.error(error);
        return false;
    }
}

// ── 預先翻譯背景下載好的 Claude Code 新版 ─────────────────
//
// VS Code 在背景更新擴充功能時，新版先解壓到擴充功能資料夾並寫進 extensions.json，
// 要等下次重開（或重新啟動擴充功能）才換上。以前要等新版真的跑起來才翻譯，那時介面已經用英文載入，
// 所以 Claude Code 每次更新（幾乎每天）之後重開，都得再重載一次介面。
// 趁新版還沒啟用就先翻好它的 webview/index.js，重開後直接就是中文。
// 只動 webview：主程式（extension.js）改寫要等那一版真的啟用才能驗證，仍在啟動時處理。

let pretranslateDeps = null;     // activate() 時設定 { locator, translator, backup, config }
let pretranslateTimer = null;
const pretranslated = new Set(); // 這次執行期間已處理過的「資料夾｜翻譯包簽章」

/** 下次會載入、但還沒在跑的 Claude Code（以 VS Code 的 extensions.json 為準）；沒有就回傳 null */
function findPendingClaudeInstall(config) {
    const id = config.get('claudeCodeExtensionId') || 'Anthropic.claude-code';
    const running = vscode.extensions.getExtension(id);
    if (!running) return null;
    const dir = path.dirname(running.extensionPath);
    let list;
    try {
        list = JSON.parse(fs.readFileSync(path.join(dir, 'extensions.json'), 'utf8'));
    } catch (e) {
        return null; // 舊版 VS Code 或特殊安裝方式沒有這個檔，就維持原本「啟用後才翻」
    }
    if (!Array.isArray(list)) return null;
    const entry = list.find(e => e && e.identifier && String(e.identifier.id).toLowerCase() === id.toLowerCase());
    if (!entry || !entry.version || !entry.relativeLocation) return null;
    const runningVersion = running.packageJSON && running.packageJSON.version;
    if (runningVersion && compareVersion(entry.version, runningVersion) <= 0) return null;
    const folder = path.join(dir, entry.relativeLocation);
    if (path.resolve(folder).toLowerCase() === path.resolve(running.extensionPath).toLowerCase()) return null;
    // package.json 的版本對得上才算解壓完成
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
        if (pkg.version !== entry.version) return null;
    } catch (e) {
        return null;
    }
    return { folder, version: entry.version };
}

async function pretranslatePending() {
    if (!pretranslateDeps || !extContext) return false;
    const { locator, translator, backup, config } = pretranslateDeps;
    if (extContext.globalState.get(KEY_RESTORED)) return false;     // 使用者還原成原版了
    if (config.get('autoApplyOnUpdate') === false) return false;    // 使用者不要更新後自動套用
    try {
        const pending = findPendingClaudeInstall(config);
        if (!pending) return false;
        const mainFile = locator.findMainFile(pending.folder);
        if (!mainFile) return false;
        const key = `${pending.folder}|${translator.getSignature()}`;
        if (pretranslated.has(key)) return false;

        if (config.get('createBackup') !== false && !backup.hasBackup(mainFile)) {
            await backup.createBackup(mainFile);
        }
        let base = backup.readBackup(mainFile);
        if (base == null) base = fs.readFileSync(mainFile, 'utf8');
        const translated = await translator.translate(base);
        pretranslated.add(key);
        if (fs.readFileSync(mainFile, 'utf8') === translated) return false;
        fs.writeFileSync(mainFile, translated, 'utf8');
        console.log(`已預先翻譯尚未啟用的 Claude Code ${pending.version}`);
        return true;
    } catch (error) {
        console.error('預先翻譯 Claude Code 新版失敗：', error);
        return false;
    }
}

/** 合併短時間內的多次觸發（安裝時 extensions.json 會連續改好幾次） */
function schedulePretranslate(delay = 3000) {
    clearTimeout(pretranslateTimer);
    pretranslateTimer = setTimeout(() => { pretranslatePending().catch(e => console.error(e)); }, delay);
}

/** 監看擴充功能資料夾的 extensions.json：VS Code 裝好新版的那一刻就預先翻譯 */
function watchClaudeUpdates(context, config) {
    const running = vscode.extensions.getExtension(config.get('claudeCodeExtensionId') || 'Anthropic.claude-code');
    if (!running) return;
    const dir = path.dirname(running.extensionPath);
    const listFile = path.join(dir, 'extensions.json');
    const mtimeOf = () => { try { return fs.statSync(listFile).mtimeMs; } catch (e) { return 0; } };
    let lastMtime = mtimeOf();
    try {
        const watcher = fs.watch(dir, { persistent: false }, (event, name) => {
            if (name && name !== 'extensions.json') return;
            // 只看修改時間：讀取檔案也可能觸發事件（存取時間），不擋的話會自己觸發自己
            const now = mtimeOf();
            if (now === lastMtime) return;
            lastMtime = now;
            schedulePretranslate();
        });
        watcher.on('error', e => console.warn('監看擴充功能資料夾失敗：', e));
        context.subscriptions.push({ dispose: () => { clearTimeout(pretranslateTimer); watcher.close(); } });
    } catch (error) {
        console.warn('無法監看擴充功能資料夾，改成只在啟動與套用時檢查：', error);
    }
}

/**
 * 驗證上一次的主程式改寫有沒有把 Claude Code 弄壞。
 *
 * 寫入 extension.js 前會留下 KEY_HOST_PENDING，所以只要這個標記還在，就表示
 * 改寫過但還沒確認過結果。這裡主動叫 Claude Code 啟用：activate() 在啟用函式
 * 丟例外時會 reject，正好當成「改壞了」的信號。
 *
 * 壞掉就立刻還原官方原版，並把失敗的 Claude Code 版本記起來不再自動重試——
 * 否則會變成「套用→壞掉→還原→再套用」的無限輪迴。
 *
 * 一定要在這一輪重新套用之前先跑，否則會把上次的證據直接覆蓋掉。
 */
async function verifyHostPatch(locator, backup, config) {
    if (!extContext) return;
    const pending = extContext.globalState.get(KEY_HOST_PENDING);
    if (!pending) return;

    const s = S(config);
    const claudeExt = vscode.extensions.getExtension(
        config.get('claudeCodeExtensionId') || 'Anthropic.claude-code'
    );
    if (!claudeExt) return; // Claude Code 被移除了，沒什麼好驗的

    try {
        await claudeExt.activate();
        await extContext.globalState.update(KEY_HOST_PENDING, undefined); // 啟用正常，這次改寫算過關
    } catch (error) {
        console.error('套用主程式翻譯後 Claude Code 無法啟用，正在還原：', error);
        const claudePath = await locator.findClaudeCodeExtension();
        const hostFile = claudePath && locator.findHostFile(claudePath);
        if (hostFile) await backup.restoreBackup(hostFile);
        await extContext.globalState.update(KEY_HOST_PENDING, undefined);
        await extContext.globalState.update(KEY_HOST_DISABLED, pending.claudeVersion || 'unknown');
        const choice = await vscode.window.showWarningMessage(
            s.hostReverted, s.btnReloadNow, s.btnLater);
        if (choice === s.btnReloadNow) vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
}

/**
 * 套用擴充主程式（extension.js）的翻譯。
 *
 * 這個檔案由 VS Code 直接執行，改壞不是「某句話沒翻到」而是 Claude Code 整個
 * 無法啟用，因此比 webview 多兩道保險：
 *   1. 寫入前先用 vm.Script 編譯一次（只解析不執行），過不了就放棄這次改寫。
 *   2. 寫入前留下待驗證標記，下次啟動由 verifyHostPatch() 確認能不能啟用。
 */
async function applyHostTranslation(locator, translator, backup, config) {
    if (!extContext) return false;
    if (config.get('translateHost') === false) return false;
    if (translator.getHostCount() === 0) return false;

    const s = S(config);
    const version = locator.getClaudeCodeVersion() || 'unknown';
    // 這個版本曾經改壞過就不再自動重試，等使用者按「重新嘗試」
    if (extContext.globalState.get(KEY_HOST_DISABLED) === version) return false;

    try {
        const claudePath = await locator.findClaudeCodeExtension();
        if (!claudePath) return false;
        const hostFile = locator.findHostFile(claudePath);
        if (!hostFile) return false;

        if (config.get('createBackup') !== false && !backup.hasBackup(hostFile)) {
            await backup.createBackup(hostFile);
        }
        let base = backup.readBackup(hostFile);
        if (base == null) base = fs.readFileSync(hostFile, 'utf8');

        const translated = await translator.translateHost(base);
        if (fs.readFileSync(hostFile, 'utf8') === translated) return false; // 內容沒變

        // 只解析編譯、不執行：字串替換弄壞引號或括號在這裡就會擋下來
        try {
            new vm.Script(translated, { filename: hostFile });
        } catch (error) {
            console.error('主程式翻譯後語法檢查失敗，放棄改寫：', error);
            if (config.get('showNotifications') !== false) {
                vscode.window.showWarningMessage(s.hostSyntaxFail);
            }
            return false;
        }

        await extContext.globalState.update(KEY_HOST_PENDING, { claudeVersion: version, at: Date.now() });
        fs.writeFileSync(hostFile, translated, 'utf8');
        return true;
    } catch (error) {
        console.error('套用主程式翻譯失敗：', error);
        return false;
    }
}

/**
 * 就地重載所有 webview，讓已載入的 Claude 介面吃到磁碟上的新內容。
 *
 * 翻譯改的是 webview/index.js，但 Claude 的檢視與編輯器面板都設了 retainContextWhenHidden，
 * 一旦載入就不再重建——這正是「關掉 VS Code 重開、對話還在卻是英文」的原因：
 * 視窗還原時 webview 先載入了套用前的檔案，之後才輪到本擴充功能套用翻譯。
 *
 * VS Code 沒有公開 API 可以只重載某一個 webview，只有開發者動作
 * `workbench.action.webview.reloadWebviewAction`（會重載視窗內全部 webview）。
 * 它不是正式 API，因此失敗時退回「重新載入視窗」。
 */
/**
 * 視窗裡是否有 Claude 開在編輯器分頁的對話（webview panel，viewType 形如 mainThreadWebview-claudeVSCodePanel）。
 *
 * 「就地重載 webview」走的是 VS Code 的 reloadWebviewAction，它會把視窗內所有 webview 一起重載。
 * Claude 的側邊欄檢視可以正常重建，但開在編輯器分頁的對話重載後不會重新初始化——畫面整片空白、
 * 連載入中都不會顯示，只能關掉分頁重開。因此只要有這種分頁存在，就改走整個視窗重新載入：
 * 慢一點，但 Claude 有註冊 webview 序列化器（claudeVSCodePanel），對話會原封不動回來。
 */
function hasClaudePanelTabs() {
    try {
        for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
                const viewType = tab && tab.input && tab.input.viewType;
                if (typeof viewType === 'string' && /claude/i.test(viewType)) return true;
            }
        }
    } catch (e) {
        // tabGroups 在舊版 VS Code 可能不存在；判不出來就當作沒有，維持原本的就地重載
    }
    return false;
}

async function reloadWebviews(config) {
    const s = S(config);
    if (hasClaudePanelTabs()) {
        // 有對話開在編輯器分頁 → 直接重新載入視窗（Claude 會把對話還原）。
        // 以前手動按的會先跳通知再問一次，但通知幾秒後就自動收起，沒點到又得重按一次重載。
        vscode.commands.executeCommand('workbench.action.reloadWindow');
        return false;
    }
    try {
        await vscode.commands.executeCommand('workbench.action.webview.reloadWebviewAction');
        webviewStale = false;
        return true;
    } catch (error) {
        console.warn('就地重載 webview 失敗：', error);
        const choice = await vscode.window.showWarningMessage(s.errWebviewReload, s.btnReloadNow, s.btnLater);
        if (choice === s.btnReloadNow) vscode.commands.executeCommand('workbench.action.reloadWindow');
        return false;
    }
}

/**
 * 重新套用翻譯並就地重載 Claude 介面（Claude 側邊欄標題列按鈕與快速選單皆指向此）。
 * 一路靜默，成功後只給一句結果——中途再彈「要不要重新載入」反而多一步。
 */
async function reloadClaudeUi(locator, translator, backup, config) {
    const s = S(config);
    if (extContext) await extContext.globalState.update(KEY_RESTORED, false);
    await applyTranslation(locator, translator, backup, config, true, true);
    const ok = await reloadWebviews(config);
    updateStatusBar(locator, backup, translator, config);
    if (ok && config.get('showNotifications') !== false) {
        // 就地重載走的是 VS Code 的 reloadWebviewAction：指令本身一定會成功回來，
        // 但 webview 偶爾會重新註冊 service worker 失敗，畫面變成「Error loading webview」。
        // 我們無法從擴充功能這邊偵測，所以直接附上重新載入視窗的按鈕當作一鍵補救。
        const choice = await vscode.window.showInformationMessage(s.uiReloaded, s.btnReloadNow);
        if (choice === s.btnReloadNow) vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
}

/**
 * 啟動／更新後剛套用完 → 已開著的 Claude 介面仍是英文，這裡問一次要不要就地重載。
 * 設定 autoReloadClaudeUi 為 true 則直接重載不再詢問。
 */
async function offerUiReload(locator, translator, backup, config) {
    const s = S(config);
    if (config.get('autoReloadClaudeUi')) {
        // 有 Claude 開在編輯器分頁時，自動重載走的是「重新載入視窗」——重載後本擴充又會重新啟動。
        // 萬一哪天又出現「套用→重載→再套用」的情況，這道閘門讓它最多只發生一次，
        // 不會把使用者鎖在無限重開裡；真的還沒生效，手動按一次重載即可。
        if (extContext && Date.now() - (extContext.globalState.get(KEY_LAST_AUTO_RELOAD) || 0) < AUTO_RELOAD_GUARD_MS) {
            console.warn('剛剛才自動重載過，這次跳過，避免無限重載');
            updateStatusBar(locator, backup, translator, config);
            return;
        }
        if (extContext) await extContext.globalState.update(KEY_LAST_AUTO_RELOAD, Date.now());
        await reloadWebviews(config);
        updateStatusBar(locator, backup, translator, config);
        return;
    }
    if (config.get('showNotifications') === false) return;
    // 有對話開在編輯器分頁時只能重新載入視窗（就地重載會讓分頁變空白），只留這個按鈕
    const choice = hasClaudePanelTabs()
        ? await vscode.window.showInformationMessage(s.uiApplyPendingWindow, s.btnReloadNow, s.btnLater)
        : await vscode.window.showInformationMessage(s.uiApplyPending, s.btnReloadUi, s.btnReloadNow, s.btnLater);
    if (choice === s.btnReloadUi) {
        await reloadWebviews(config);
        updateStatusBar(locator, backup, translator, config);
    } else if (choice === s.btnReloadNow) {
        vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
}

/**
 * 還原官方原版（並記住使用者選擇，避免下次啟動又自動套用）
 */
async function restoreOriginal(locator, backup, config) {
    const s = S(config);
    try {
        const claudePath = await locator.findClaudeCodeExtension();
        if (!claudePath) { vscode.window.showErrorMessage(s.errNoExtShort); return; }
        const mainFilePath = locator.findMainFile(claudePath);
        if (!mainFilePath) { vscode.window.showErrorMessage(s.errNoWebview); return; }

        const restored = await backup.restoreBackup(mainFilePath);
        if (!restored) { vscode.window.showErrorMessage(s.errNoBackup); return; }

        // 主程式也改寫過就一起還原，否則會留下半套中文
        const hostFile = locator.findHostFile(claudePath);
        if (hostFile && backup.hasBackup(hostFile)) await backup.restoreBackup(hostFile);

        // 已預先翻譯、還沒啟用的新版也還原，不然重開換上新版又變回中文
        clearTimeout(pretranslateTimer);
        const pending = findPendingClaudeInstall(config);
        const pendingFile = pending && locator.findMainFile(pending.folder);
        if (pendingFile && backup.hasBackup(pendingFile)) await backup.restoreBackup(pendingFile);
        pretranslated.clear();

        // 記住「已還原」，讓啟動/更新時不再自動套用
        if (extContext) {
            await extContext.globalState.update(KEY_RESTORED, true);
            await extContext.globalState.update(KEY_HOST_PENDING, undefined);
        }

        if (config.get('showNotifications') !== false) {
            const choice = await vscode.window.showInformationMessage(
                s.restoreSuccess, s.btnReloadNow, s.btnLater
            );
            if (choice === s.btnReloadNow) vscode.commands.executeCommand('workbench.action.reloadWindow');
        }
    } catch (error) {
        vscode.window.showErrorMessage(s.errRestoreFail(error.message));
        console.error(error);
    }
}

/**
 * 切換介面語言（繁體 / 簡體 / 跟隨系統）。
 * 僅更新 language 設定；實際重新套用由設定變更監聽器處理。
 */
async function switchLanguage(config) {
    const s = S(config);
    const current = config.get('language') || 'auto';
    const tag = v => (current === v ? ' ' + s.switchCurrentTag : '');
    const items = [
        { label: s.switchAutoLabel + tag('auto'), description: s.switchAutoDesc, value: 'auto' },
        { label: s.switchTwLabel + tag('zh-TW'), value: 'zh-TW' },
        { label: s.switchCnLabel + tag('zh-CN'), value: 'zh-CN' },
    ];
    const pick = await vscode.window.showQuickPick(items, {
        title: s.switchTitle,
        placeHolder: s.switchPlaceholder
    });
    if (!pick || pick.value === current) return;

    // 切換語言即視為要套用 → 先解除「還原」狀態，再更新設定觸發重新套用
    if (extContext) await extContext.globalState.update(KEY_RESTORED, false);
    await config.set('language', pick.value);
}

/**
 * 顯示狀態資訊
 */
async function showStatusInfo(locator, backup, translator, config) {
    const s = S(config);
    const state = await getState(locator, backup);
    const version = locator.getClaudeCodeVersion();
    const restored = extContext && extContext.globalState.get(KEY_RESTORED);
    const meta = config.getLanguageMeta();
    const stateText = state.translated ? s.siStateTranslated : (state.hasFile ? s.siStateOriginal : s.siStateNotFound);
    const lines = [
        s.siStateLabel(stateText),
        s.siLangLabel(meta.label),
        s.siPackLabel(translator.getPackVersion()),
        s.siPackSource(translator.getPackSource()),
        s.siVersionLabel(version),
        s.siCountLabel(translator.getBuiltInCount()),
        restored ? s.siAutoOff : s.siAutoOn,
        state.mainFilePath ? s.siTargetLabel(state.mainFilePath) : '',
        state.hasFile ? s.siBackupLabel(state.hasBackup) : '',
    ].filter(Boolean);

    const choice = await vscode.window.showInformationMessage(
        s.siTitle + lines.join('\n'),
        { modal: true },
        s.siBtnApply, s.siBtnScan, s.siBtnRestore
    );
    if (choice === s.siBtnApply) vscode.commands.executeCommand('claudeCodeZh.reloadTranslation');
    else if (choice === s.siBtnScan) vscode.commands.executeCommand('claudeCodeZh.scanUntranslated');
    else if (choice === s.siBtnRestore) vscode.commands.executeCommand('claudeCodeZh.restoreOriginal');
}

/** 判斷字串是否像「使用者看得到的介面文案」（排除識別字、路徑、程式碼片段） */
function looksLikeUiText(str) {
    if (/[一-鿿]/.test(str)) return false;             // 已含中文
    if (!/[A-Za-z]/.test(str)) return false;                   // 無英文字母
    if (/^[a-z0-9_]+$/.test(str)) return false;                // 純識別字
    if (/^\//.test(str)) return false;                         // 斜線指令 /login…
    if (!/\s/.test(str) && /[_]/.test(str)) return false;      // css module / 內部識別字
    if (/^\$|[{}]|=>|;|:\/\//.test(str)) return false;
    if (SCAN_IGNORE.has(str)) return false;
    return true;
}

/**
 * 判斷是否為「多字自然語言片語」。
 * 供變數參照掃描使用：變數對照表較容易誤收 CSS 類名／識別字（如 "ghost-text"），
 * 但真正的使用者文案幾乎都是含空格的多字句子，故以此再收斂以避免雜訊。
 */
function isNaturalPhrase(str) {
    if (!/ /.test(str)) return false;                          // 需含空格（多字）
    if (/[{}<>$\\`=;|~^*[\]]/.test(str)) return false;         // 含程式碼字元
    if (/=>|:\/\//.test(str)) return false;
    const words = str.trim().split(/\s+/);
    if (words.length < 2) return false;
    const alpha = words.filter(w => /^[A-Za-z][A-Za-z'.,!?():;/-]*$/.test(w)).length;
    return alpha / words.length >= 0.7;                        // 七成以上為字母詞才算自然語言
}

/**
 * 建立「變數／常數名 → 字串字面值」對照表。
 * minify 常把較長的字串提取成模組層級變數（如 var dN="Enable Remote Control…"），
 * UI 再以 label:dN 參照，導致純字面值掃描抓不到。此表用來還原這類字串。
 * 只收 ≥2 字元的識別字（單字母多為 scope-local 且會互相衝突）；同名多次賦值取第一個。
 */
function buildConstMap(content) {
    const map = Object.create(null);
    const re = /(?:^|[,;{(\s])([A-Za-z_$][A-Za-z0-9_$]+)\s*=\s*"((?:[^"\\]|\\.){2,200})"/g;
    let m;
    while ((m = re.exec(content))) {
        if (!(m[1] in map)) map[m[1]] = m[2];
    }
    return map;
}

/**
 * 從「翻譯後」的內容中找出仍為英文的樣板字串（`… ${變數} …`）。
 *
 * 樣板字串沒有 prop:"…" 這種好認的外框，得靠兩層判斷才不會把程式碼一起撈進來：
 *  a. 形態：不含程式碼字元、以大寫或佔位符開頭、四個以上英文單字、佔位符內不得再包字串。
 *  b. 位置：前後 TPL_LOCALITY 字元內要有足夠中文。本函式吃的是「已套用翻譯」的內容，
 *     Claude 自家 UI 翻完後中文密集，內嵌的 Monaco 編輯器區段幾乎不會有中文，
 *     以此擋掉 Tree element not found、Semantic token… 之類的內部訊息。
 */
function findTemplateUntranslated(translatedContent) {
    const results = new Set();
    const re = /`((?:[^`\\]|\\.){12,300})`/g;
    let m;
    while ((m = re.exec(translatedContent))) {
        const raw = m[1];
        if (!templateLooksLikeText(raw, TPL_MIN_WORDS)) continue;
        if (TPL_DIAGNOSTIC_CTX.test(translatedContent.slice(Math.max(0, m.index - 24), m.index))) continue;
        const near = translatedContent.slice(Math.max(0, m.index - TPL_LOCALITY), m.index + TPL_LOCALITY);
        if ((near.match(RE_CJK_G) || []).length < TPL_LOCALITY_CJK) continue;
        results.add(raw);
    }
    return results;
}

/**
 * 樣板字串的「形態」判斷：把佔位符抽掉之後，看起來是不是一句人話。
 *
 * 兩處共用，差別只在單字數門檻：
 *  - 全域樣板字串掃描用 TPL_MIN_WORDS（較嚴），另以「鄰近是否有中文」把關；
 *  - 掛在介面屬性上的樣板字串用 TPL_PROP_MIN_WORDS（較寬），因為屬性本身已是夠強的證據。
 *    Collapse ${群組名}、Move to "${群組名}" 只有一到兩個單字，舊門檻一律擋掉。
 */
function templateLooksLikeText(raw, minWords) {
    if (RE_CJK.test(raw)) return false;                          // 已翻譯
    if (/\$\{[^{}]*[`'"][^{}]*\}/.test(raw)) return false;       // 佔位符內含字串 → 巢狀程式碼
    const plain = raw.replace(/\$\{[^{}]*\}/g, '\u0000');        // 佔位符換成單一標記再判形態
    if (/[<>\\/=;|~^&*+\[\]{}()#@]/.test(plain)) return false;   // 程式碼字元
    if (/\n|\t|  /.test(plain)) return false;                    // 多行／縮排 → 程式碼或樣板
    if (/:\S/.test(plain)) return false;                         // key:value
    if (!/^["\u0000A-Z]/.test(plain)) return false;             // 需以大寫、佔位符或引號開頭（濾掉串接片段）
    // 外圍的引號／括號會被切成獨立「單字」，把 Move to "${名稱}" 的字母詞比例壓到 0.5，
    // 故先剝掉外圍標點再算比例，純標點的詞不列入分母。
    const words = plain.split(/[\u0000\s]+/)
        .map(w => w.replace(/^["'`(\[]+|["'`)\].,!?;:]+$/g, ''))
        .filter(Boolean);
    if (words.length === 0) return false;
    const alpha = words.filter(w => /^[A-Za-z][A-Za-z'’.,!?%:;-]*$/.test(w));
    if (alpha.length < minWords || alpha.length / words.length < 0.8) return false;
    if (SCAN_IGNORE.has(raw) || TPL_IGNORE.some(re2 => re2.test(raw))) return false;
    return true;
}

// 屬性值的四種寫法（用途見 findPropValueStrings）
const RE_VALUE_STR = /^"((?:[^"\\]|\\.){2,160})"/;
const RE_VALUE_TPL = /^`((?:[^`\\]|\\.){2,300})`/;
const RE_VALUE_TERNARY = /^[^,;{}]{0,120}?\?\s*("(?:[^"\\]|\\.){2,160}"|`(?:[^`\\]|\\.){2,300}`)\s*:\s*("(?:[^"\\]|\\.){2,160}"|`(?:[^`\\]|\\.){2,300}`)/;

/** 跳過字串／樣板字面值，回傳結束引號的位置（處理跳脫字元） */
function skipQuoted(text, i) {
    const quote = text[i];
    for (let j = i + 1; j < text.length; j++) {
        if (text[j] === '\\') { j++; continue; }
        if (text[j] === quote) return j;
    }
    return text.length;
}

/** 取出以括號開頭的完整範圍；字串內的括號不計入巢狀深度 */
function readBalanced(text) {
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"' || ch === "'" || ch === '`') { i = skipQuoted(text, i); continue; }
        if (ch === '[' || ch === '{' || ch === '(') depth++;
        else if (ch === ']' || ch === '}' || ch === ')') { if (--depth === 0) return text.slice(0, i + 1); }
    }
    return text;
}

/**
 * 取出陣列的「直接元素」中的字串／樣板字面值。
 *
 * children:[b("span",{className:…,"aria-hidden":"true"}),"Answering…"] 這種寫法裡，
 * 真正的文案是排在子元件後面的直接元素；巢狀在 b(…) 內的 "true"、CSS 類名、
 * aria-* 屬性名全都不是文案。不分深度一律撈的話，一次掃描會多出三百條雜訊。
 */
function readArrayElements(span) {
    const out = [];
    let depth = 0;
    for (let i = 0; i < span.length; i++) {
        const ch = span[i];
        if (ch === '"' || ch === "'" || ch === '`') {
            const end = skipQuoted(span, i);
            if (depth === 1 && ch !== "'") out.push({ text: span.slice(i + 1, end), tpl: ch === '`' });
            i = end;
            continue;
        }
        if (ch === '[' || ch === '{' || ch === '(') depth++;
        else if (ch === ']' || ch === '}' || ch === ')') depth--;
    }
    return out;
}

/**
 * 掃描介面屬性的「值」。minify 之後同一個屬性有四種常見寫法，
 * 舊版只認第一種，2.1.229 的側邊提問與分組功能因此一次漏掉 17 條：
 *
 *   label:"New group"                             ← 字面值
 *   title:`Collapse ${群組名}`                     ← 樣板字串
 *   label:x?"Switch to session":"Resume session"   ← 三元運算子
 *   children:[b(圖示),"New group"]                 ← 陣列元素
 *
 * 一律以「屬性名」為錨點，這是雜訊壓得住的關鍵：同樣的字串出現在其他位置不看。
 */
function findPropValueStrings(translatedContent, results) {
    const props = translatedContent.includes(MONACO_MARK) ? LITERAL_PROPS : LITERAL_PROPS.concat(DESC_PROP);
    const names = props.map(p => p.replace(/-/g, '\\-')).join('|');
    // 屬性名可能帶引號（"aria-label":"…"）；前方需為非識別字字元，以免 xxxLabel: 之類誤命中。
    // 另一種錨點是介面函式的引數位置（showNotification(…)），值的寫法與屬性完全相同，共用同一套解析。
    const re = new RegExp('(?<![A-Za-z0-9_$])(?:"?(' + names + ')"?\\s*:|(?:' + UI_CALLS.join('|') + ')\\s*\\()', 'g');
    let phraseOnly = false;
    const take = (raw, isTpl) => {
        if (phraseOnly && !/\s/.test(raw)) return;
        if (isTpl) { if (templateLooksLikeText(raw, TPL_PROP_MIN_WORDS)) results.add(raw); }
        else if (looksLikeUiText(raw)) results.add(raw);
    };
    let m;
    while ((m = re.exec(translatedContent))) {
        phraseOnly = PHRASE_ONLY_PROPS.has(m[1]);
        const from = m.index + m[0].length;
        const tail = translatedContent.slice(from, from + PROP_VALUE_WINDOW);
        let v;
        if ((v = RE_VALUE_STR.exec(tail))) { take(v[1], false); continue; }
        if ((v = RE_VALUE_TPL.exec(tail))) { take(v[1], true); continue; }
        if ((v = RE_VALUE_TERNARY.exec(tail))) {
            for (const branch of [v[1], v[2]]) take(branch.slice(1, -1), branch[0] === '`');
            continue;
        }
        if (tail[0] === '[') {
            for (const el of readArrayElements(readBalanced(tail))) {
                // 陣列元素比屬性值鬆散得多，需再過一道文案門檻：
                // 大寫開頭（Answering…／New group）或多字片語（← Back to list），
                // 否則像 "and "、"from " 這種串接碎片會把清單灌爆。
                if (el.tpl) take(el.text, true);
                else if (/^[A-Z]/.test(el.text) || isNaturalPhrase(el.text)) take(el.text, false);
            }
        }
    }
}

/**
 * 找出「已對不上」的規則：original 在原始英文檔中完全比對不到。
 *
 * 舊版遺留的規則本來就會對不上（留著服務尚未更新的使用者，無副作用），
 * 所以呼叫端只回報「上次還對得上、這次忽然對不上」的那些——
 * 這幾乎都代表 Claude 把該段英文改寫了。2.1.220 將 safety measures 改為 safeguards 即屬此類：
 * 漏翻掃描看不出來（新字串不在掃描樣式內），但規則失效這件事看得出來。
 */
function findDeadRules(baseContent, rules) {
    const dead = [];
    for (const rule of rules || []) {
        if (!rule || !rule.original || !rule.chinese) continue;
        try {
            const hit = rule.regex
                ? new RegExp(rule.original, (rule.flags || '').replace(/g/g, '')).test(baseContent)
                : baseContent.includes(rule.original);
            if (!hit) dead.push(rule.original);
        } catch (e) {
            // 規則本身寫錯（正規表達式無法編譯）→ 套用時 translator 會記錄，此處略過
        }
    }
    return dead;
}

/**
 * 從「翻譯後」的內容中找出仍為英文的介面字串（偵測漏翻）。
 * 三階段：(1) prop:值（字面值／樣板字串／三元運算子／陣列元素）；(2) prop:變數名 → 查對照表還原（補抓被 minify 提取成變數的長字串）；
 *        (3) 樣板字串 `… ${變數} …`（補抓改寫成 template literal 的文案）。
 */
function findUntranslated(translatedContent) {
    const results = new Set();

    // (1) 介面屬性的值：字面值／樣板字串／三元運算子／陣列元素
    findPropValueStrings(translatedContent, results);

    // (2) 變數參照：prop:變數名（如 label:dN）→ 透過對照表還原其字串值
    const constMap = buildConstMap(translatedContent);
    for (const p of VAR_PROPS) {
        const pe = p.replace(/-/g, '\\-');
        const re = new RegExp(pe + ':([A-Za-z_$][A-Za-z0-9_$]+)(?![A-Za-z0-9_$:])', 'g');
        let m;
        while ((m = re.exec(translatedContent))) {
            const val = constMap[m[1]];
            if (val && looksLikeUiText(val) && isNaturalPhrase(val)) results.add(val);
        }
    }

    // (3) 樣板字串：`… ${變數} …`
    for (const val of findTemplateUntranslated(translatedContent)) results.add(val);

    return [...results].sort();
}

/**
 * 把樣板字串裡的 ${變數名} 一律正規化成 ${}，供 scanIgnore 比對使用。
 *
 * minify 的變數名每次改版都可能換人做——Fuse.js 那兩條內部錯誤訊息在 Claude Code 2.1.238
 * 是 `${e}`，2.1.251 變成 `${$}`。清單若寫死變數名，Claude 一改版該條就失效，
 * 本來判讀過「刻意不翻」的字串又回頭洗版。比對前兩邊都正規化即可免疫於改名。
 */
function normalizePlaceholders(str) {
    return str.replace(/\$\{[^{}]*\}/g, '${}');
}

/**
 * 取得「這次才出現」的漏翻字串，並把最新清單存回 globalState。
 *
 * 與失效規則同樣的理由：掃描器涵蓋面擴大後，一次會列出近兩百條歷來未翻的字串，
 * 那是既有債務而非改版訊號。真正需要立刻處理的是「上次沒有、這次冒出來」的那些——
 * 幾乎都代表 Claude 這一版新增或改寫了介面。首次執行僅建立基準線，不回報。
 */
async function collectNewUntranslated(list, config, persist = true) {
    if (!extContext) return [];
    const lang = config.getEffectiveLanguage();
    const store = extContext.globalState.get(KEY_SEEN_UNTRANSLATED) || {};
    const prev = store[lang];
    const newly = Array.isArray(prev) ? list.filter(s => !prev.includes(s)) : [];

    // 手動掃描（persist=false）刻意不推進基準線：否則使用者在自動掃描後再按一次「掃描未翻譯字串」，
    // 「這次才出現」與「失效規則」兩段就永遠看不到了——基準線已經被前一次掃描吃掉。
    if (persist) {
        store[lang] = list;
        await extContext.globalState.update(KEY_SEEN_UNTRANSLATED, store);
    }
    return newly;
}

/**
 * 取得「這次才失效」的規則，並把最新的失效清單存回 globalState。
 *
 * 只回報差異而非全部：內建翻譯刻意保留舊版字串的規則（例如 2.1.216 以前的 safety measures 版文案），
 * 這些在新版本本來就對不上，每次都列出來只會變成雜訊。反之「上次還對得上、這次忽然對不上」，
 * 代表 Claude 動了那段英文，才是需要人工確認的訊號。
 * 首次執行僅建立基準線，不回報。
 */
async function collectNewlyDeadRules(baseContent, translator, config, persist = true) {
    if (!extContext) return [];
    const lang = config.getEffectiveLanguage();
    const rules = (translator.getCurrentRules().translations) || [];
    const dead = findDeadRules(baseContent, rules);

    const store = extContext.globalState.get(KEY_DEAD_RULES) || {};
    const prev = store[lang];
    const newly = Array.isArray(prev) ? dead.filter(d => !prev.includes(d)) : [];

    // 與漏翻字串同樣的理由：手動掃描不推進基準線，報告才能重看
    if (persist) {
        store[lang] = dead;
        await extContext.globalState.update(KEY_DEAD_RULES, store);
    }
    return newly;
}

/**
 * 掃描目前版本尚未翻譯的介面字串
 * @param {boolean} quiet 由更新流程呼叫時為 true（不彈「沒有漏翻」的提示）
 */
async function scanUntranslated(locator, translator, backup, config, quiet) {
    const s = S(config);
    try {
        const claudePath = await locator.findClaudeCodeExtension();
        if (!claudePath) { if (!quiet) vscode.window.showErrorMessage(s.errScanNoExt); return 0; }
        const mainFilePath = locator.findMainFile(claudePath);
        if (!mainFilePath) { if (!quiet) vscode.window.showErrorMessage(s.errScanNoWebview); return 0; }

        let base = backup.readBackup(mainFilePath);
        if (base == null) base = fs.readFileSync(mainFilePath, 'utf8');
        // 失效規則的判斷要對著「還原跳脫後」的原文，和實際套用時看到的一致
        base = Translator.decodeUnicodeEscapes(base);
        const translated = await translator.translate(base);
        const all = findUntranslated(translated);
        // 翻譯包裡列為「刻意不翻」的先濾掉，只留下真正需要處理的
        const ignoreSet = new Set([...translator.getScanIgnore()].map(normalizePlaceholders));
        const list = all.filter(str => !ignoreSet.has(normalizePlaceholders(str)));
        const ignoredCount = all.length - list.length;
        const newly = await collectNewUntranslated(list, config, quiet);
        const newlyDead = await collectNewlyDeadRules(base, translator, config, quiet);

        // 保存結果供「跳到字串」定位
        lastScan = { list, filePath: mainFilePath };

        const version = locator.getClaudeCodeVersion();
        const meta = config.getLanguageMeta();
        outputChannel.clear();
        outputChannel.appendLine(s.scanHeaderTitle);
        outputChannel.appendLine(s.scanHeaderMeta(version, meta.label));
        outputChannel.appendLine(s.scanHeaderCount(list.length));
        if (newly.length > 0) {
            // 新增的排在最前面並另立標題：一次列兩百條時，這幾條才是要看的
            outputChannel.appendLine(s.scanNewTitle(newly.length));
            newly.forEach((str, i) => outputChannel.appendLine(`${String(i + 1).padStart(3, ' ')}. ${str}`));
            outputChannel.appendLine(s.scanAllTitle(list.length));
        }
        list.forEach((str, i) => outputChannel.appendLine(`${String(i + 1).padStart(3, ' ')}. ${str}`));
        outputChannel.appendLine(s.scanHeaderTip);
        if (ignoredCount > 0) outputChannel.appendLine(s.scanIgnoredNote(ignoredCount));
        if (newlyDead.length > 0) {
            outputChannel.appendLine(s.scanDeadTitle(newlyDead.length));
            newlyDead.forEach((str, i) => outputChannel.appendLine(`${String(i + 1).padStart(3, ' ')}. ${str}`));
            outputChannel.appendLine(s.scanDeadTip);
        }

        if (list.length > 0) {
            const found = newly.length > 0 ? s.scanFoundWarnNew(list.length, newly.length) : s.scanFoundWarn(list.length);
            const warn = newlyDead.length > 0 ? s.scanFoundWarnBoth(list.length, newlyDead.length) : found;
            const choice = await vscode.window.showWarningMessage(warn, s.btnGoto, s.btnViewList);
            if (choice === s.btnViewList) outputChannel.show(true);
            else if (choice === s.btnGoto) await gotoUntranslated(locator, translator, backup, config);
        } else if (newlyDead.length > 0) {
            const choice = await vscode.window.showWarningMessage(s.scanDeadWarn(newlyDead.length), s.btnViewList);
            if (choice === s.btnViewList) outputChannel.show(true);
        } else if (!quiet) {
            vscode.window.showInformationMessage(s.scanClean);
        }
        return list.length;
    } catch (error) {
        if (!quiet) vscode.window.showErrorMessage(s.errScanFail(error.message));
        console.error(error);
        return 0;
    }
}

/**
 * 檢視未翻譯清單：直接呈現「上次掃描」的結果，不重新掃描。
 * 僅在本工作階段從未掃描過（無快取）時，才自動掃描一次以產生清單。
 */
async function viewUntranslatedList(locator, translator, backup, config) {
    const s = S(config);
    // 尚未掃描過（例如剛重新載入視窗）→ 先掃一次，scanUntranslated 會自行輸出並提示
    if (!lastScan.filePath) {
        await scanUntranslated(locator, translator, backup, config, false);
        return;
    }
    // 已有快取 → 直接開啟輸出頻道呈現先前清單（不重新掃描）
    outputChannel.show(true);
    if (!lastScan.list.length) vscode.window.showInformationMessage(s.scanClean);
}

/** 計算 needle 在 hay 中的出現次數 */
function countOccurrences(hay, needle) {
    if (!needle) return 0;
    let n = 0, i = hay.indexOf(needle);
    while (i !== -1) { n++; i = hay.indexOf(needle, i + needle.length); }
    return n;
}

/**
 * 跳到未翻譯字串在 webview/index.js 中的位置：
 * 以 QuickPick 選擇字串，開啟檔案並選取（跳至）該字串第一個出現處。
 */
async function gotoUntranslated(locator, translator, backup, config) {
    const s = S(config);
    // 若尚無掃描結果，先靜默掃描一次
    if (!lastScan.list.length || !lastScan.filePath) {
        await scanUntranslated(locator, translator, backup, config, true);
    }
    if (!lastScan.list.length || !lastScan.filePath) {
        vscode.window.showInformationMessage(s.gotoNoResults);
        return;
    }

    let doc;
    try {
        doc = await vscode.workspace.openTextDocument(lastScan.filePath);
    } catch (e) {
        vscode.window.showErrorMessage(s.errScanNoWebview);
        return;
    }
    const text = doc.getText();

    const items = lastScan.list.map(str => {
        const count = countOccurrences(text, '"' + str + '"') || countOccurrences(text, str);
        return { label: str, description: s.gotoOccur(count), value: str };
    });

    const pick = await vscode.window.showQuickPick(items, {
        title: s.gotoTitle,
        placeHolder: s.gotoPlaceholder,
        matchOnDescription: true,
    });
    if (!pick) return;

    const quoted = '"' + pick.value + '"';
    let idx = text.indexOf(quoted);
    let len = quoted.length;
    if (idx < 0) { idx = text.indexOf(pick.value); len = pick.value.length; }
    if (idx < 0) { vscode.window.showInformationMessage(s.gotoNotFound); return; }

    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    const start = doc.positionAt(idx);
    const end = doc.positionAt(idx + len);
    editor.selection = new vscode.Selection(start, end);
    editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenter);
}

/**
 * 偵測 Claude Code 版本是否變動，若變動則自動掃描未翻譯字串並提示
 */
async function checkVersionChange(locator, translator, backup, config) {
    if (!extContext) return;
    const version = locator.getClaudeCodeVersion();
    if (!version) return;
    const last = extContext.globalState.get(KEY_LAST_VERSION);
    if (last === version) return;
    await extContext.globalState.update(KEY_LAST_VERSION, version);
    if (!last) return; // 首次安裝本擴充，不打擾
    if (extContext.globalState.get(KEY_RESTORED)) return; // 使用者選擇原版
    // 漏翻掃描是維護翻譯包用的，預設不打擾一般使用者：
    // 他們看到「有 N 條沒翻到」也只能等新版翻譯包，提示反而像壞掉。
    // 想盯著 Claude 改版的人（作者、想自己補規則的人）把 scanOnUpdate 打開即可。
    if (config.get('scanOnUpdate') !== true) return;
    // 版本已更新 → 靜默掃描，有漏翻才提示
    await scanUntranslated(locator, translator, backup, config, true);
}

function deactivate() {
    console.log('Claude Code 中文化擴充功能已停用');
}

module.exports = { activate, deactivate };
