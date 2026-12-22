#!/usr/bin/env node
/**
 * 行為不變式：翻譯只能動「顯示用」的字串。
 *
 * 用法：node scripts/dev/invariants.js <專案根目錄> <zh-TW|zh-CN> <index.js.bak> [版本標籤]
 *
 * 兩類檢查：
 *   [值]   程式拿來比較、查表、當識別字用的英文必須原封不動——翻了功能會壞，而且畫面上
 *          看不出異狀，是漢化包最容易踩的坑。一律問「翻譯前後出現次數有沒有變」，
 *          不寫死次數：Claude 每次改版都在換 minify 變數名、同一句也可能多出一處，
 *          寫死只會換來一堆假警報，掩蓋真正的問題。
 *   [顯示] 確認該翻的地方真的翻到了，避免規則被改壞卻沒人發現。
 *
 * 每次補完漏翻、發版前都要跑過繁簡兩種語言。新規則若動到任何比較位置，就在這裡補一條。
 */
const fs = require('fs'), path = require('path');
const [ROOT, LANG, SRC, TAG = ''] = process.argv.slice(2);
const pack = JSON.parse(fs.readFileSync(path.join(ROOT, 'translations', LANG + '.json'), 'utf8'));
const raw = require('../../lib/translator').decodeUnicodeEscapes(fs.readFileSync(SRC, 'utf8'));
let c = raw;
for (const r of pack.translations) {
    if (r.regex) c = c.replace(new RegExp(r.original, r.flags || 'g'), r.chinese);
    else c = c.replaceAll(r.original, r.chinese);
}
const n = s => c.split(s).length - 1;
/** 這個字串翻譯前後的出現次數相同（而且原本就存在） */
const keep = s => {
    const before = raw.split(s).length - 1;
    return before > 0 && c.split(s).length - 1 === before;
};
const keepRx = re => {
    const before = (raw.match(re) || []).length;
    return before > 0 && (c.match(re) || []).length === before;
};
/** 可能已隨版本搬走或移除的程式碼：原文不存在就算通過，存在就必須維持原樣。
 *  2.1.332 起 Monaco 拆到 webview/monaco.js（語言包不改寫該檔），原本在 index.js 的 Monaco 內部表會整批消失。 */
const keepOpt = s => (raw.split(s).length - 1 === 0) || keep(s);
const keepRxOpt = re => ((raw.match(re) || []).length === 0) || keepRx(re);
const tw = LANG === 'zh-TW';

/** 2.1.335 起程式會用 [aria-label="..."] 當選擇器找元素：屬性翻了，選擇器就要翻成同一個字，
 *  否則比對失效。檢查每個選擇器：成品中若還有英文選擇器，原始的英文屬性就必須原封不動。 */
const ariaSelectorsConsistent = () => {
    const re = /\[aria-label=\\?["']([^"'\\\]]+)\\?["']\]/g;
    const labels = new Set();
    let m;
    while ((m = re.exec(raw))) labels.add(m[1]);
    for (const label of labels) {
        const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const selLeft = (c.match(new RegExp(`\\[aria-label=\\\\?["']${esc}\\\\?["']\\]`, 'g')) || []).length;
        const attr = `"aria-label":"${label}"`;
        if (selLeft > 0 && c.split(attr).length !== raw.split(attr).length) return false;
    }
    return true;
};

const checks = [
    ['值', ariaSelectorsConsistent(), 'aria-label 選擇器與屬性一致（屬性翻了選擇器也要翻）'],
    ['值', keepOpt('[aria-label="Stop"]'), '送出鈕 aria-label "Stop" 選擇器保持英文'],
    // 程式碼審查工具拿 "No findings reported." 和工具輸出比對，通用規則 "No"→"否" 不能吃到這裡
    ['值', keepRxOpt(/\$\{[A-Za-z0-9_$]+\|\|"No"\} \$\{[A-Za-z0-9_$]+\([A-Za-z0-9_$]+,"finding"\)\} reported\./g), '程式碼審查 "No findings reported." 比較值保持英文'],
    // 工作通知的種類 kind:"Command"/"Agent" 會被 === 比對
    ['值', keepRxOpt(/kind:[A-Za-z0-9_$]+\?"Command":"Agent"/g), '工作通知種類 Command/Agent 保持英文'],
    // Artifact 結果判斷用 startsWith 比對 "Published "
    ['值', keepOpt('["Published ","Created a new Artifact at http"'), 'Artifact 結果前綴 "Published " 保持英文'],
    // ── 工具識別字與 Monaco 內部表 ─────────────────────────
    ['值', keep('question,"Other")'), 'AskUserQuestion 的 "Other" 保持英文'],
    ['值', keepRx(/=\"ExitPlanMode\",[A-Za-z0-9_$]+=\"Edit\",[A-Za-z0-9_$]+=\"Write\"/g), '工具識別常數 Edit／Write 保持英文'],
    ['值', keep('["Edit","Write","MultiEdit"]'), '工具名陣列保持英文'],
    ['值', keep('["Read","Grep","Search"'), '唯讀工具 Set 保持英文'],
    ['值', keepOpt('"Const","Continue","CSByte"'), 'Monaco VB 關鍵字表保持英文'],
    // 2.1.340 起宣告改用逗號串接（var Kr="Agent",p2t=…），兩種寫法都要認
    ['值', keepRx(/var [A-Za-z0-9_$]+="Agent"[;,]/g), 'Agent 工具識別常數保持英文'],
    ['值', keepRx(/name="Bash";(?:[A-Za-z]+=[^;{}]*;)*commandLabel="bash"/g), 'Bash 工具類別 name 保持英文'],
    ['值', keepRx(/name="PowerShell";commandLabel="PowerShell"/g), 'PowerShell 工具類別 name 保持英文'],
    ['值', keepRx(/name="WebFetch"/g), 'WebFetch 工具類別 name 保持英文'],
    ['值', keep('?"Agent":'), 'Task→Agent 工具名對映保持英文'],
    ['值', keepRxOpt(/([A-Za-z0-9_$]+)\[\1\.Idle=0\]="Idle"/g), 'Monaco Idle 列舉保持英文'],
    ['值', keepRxOpt(/([A-Za-z0-9_$]+)\[\1\.Event=\d+\]="Event"/g), 'Monaco Event 列舉保持英文'],
    ['值', keepOpt('case"Type":return'), 'Monaco InlayHint "Type" 比較保持英文'],
    ['值', keepOpt('["If","EndIf"]'), 'Monaco If 關鍵字保持英文'],
    ['值', keepOpt('"Declare","Default","Delegate"'), 'Monaco VB Default 關鍵字保持英文'],
    ['值', keepOpt('"Step","Stop","String"'), 'Monaco VB Stop 關鍵字保持英文'],
    ['值', keepOpt('"Optional","Or","OrElse"'), 'Monaco Or 關鍵字保持英文'],
    ['值', keep('Del:"Delete"') && keep('46:"Delete"'), '鍵碼表 Delete 保持英文'],
    ['值', keepRxOpt(/\("accessibilitySignals\.save","Save"\)/g), 'Monaco 無障礙訊號 Save 保持英文'],

    // ── 權限、勾點、沙箱、技能的行為鍵 ───────────────────
    // 2.1.335 起用量類別改寫，"Free space" 不再出現：有就必須維持英文
    ['值', keepOpt('"Free space"'), '上下文用量類別 "Free space" 比較保持英文'],
    ['值', keep('{allow:[],ask:[],deny:[]}'), '權限行為鍵 allow/ask/deny 保持英文'],
    ['值', keep('value:"auto-allow"') && keep('value:"regular"'), '沙箱模式 value 保持英文'],
    ['值', keep('["on","name-only","user-invocable-only","off"]'), '技能狀態鍵陣列保持英文'],
    ['值', keep('"Peer address":') && keep('"Session kind":'), '狀態欄位對照表的鍵保持英文'],
    ['值', keep('==="saving"?') && keep('==="deleting"'), '記憶編輯器狀態值 saving／deleting 保持英文'],
    ['值', keep('{value:"both",label:') && keep('{value:"code",label:'), '回溯選項 value 保持英文'],
    ['值', keep('local_agent:') && keep('mcp_task:'), '任務種類鍵保持英文'],
    ['值', keep('hostCredential:'), '設定來源鍵保持英文'],
    ['值', keepRx(/onClick:\(\)=>[A-Za-z0-9_$]+\("interrupt"\)/g) && keepRx(/onClick:\(\)=>[A-Za-z0-9_$]+\("continue"\)/g), '自動模式按鈕的 interrupt／continue 值保持英文'],

    // ── 拿 CLI 原文比對的字串 ───────────────────────────
    ['值', keep('==="Saving a file is not available here"'), '匯出比較值保持英文'],
    ['值', keepOpt('.includes("Unsupported control request subtype")'), '控制請求比較值保持英文'],
    ['值', keepOpt('.includes("not available in a cloud-hosted session")'), '雲端對話階段比較值保持英文'],
    // 2.1.335 起句子改成 That … 開頭
    ['值', keepRx(/empty_remote_control_session:"(?:This|That) Remote Control session/g), '遠端控制訊息對照表保持英文（反查用）'],
    // 2.1.351 起這兩處比對都已移除（Chrome 錯誤改用代碼對照表），原文不存在就跳過
    ['值', keepOpt('.startsWith("Browser extension is not connected:")'), 'Chrome 錯誤比對用的 CLI 原文保持英文'],
    ['值', keepOpt('.startsWith("Marketplace ")'), '外掛錯誤比對用的 CLI 原文保持英文'],
    ['值', keep('"No conversation found with session ID:"') && keep('"Failed to resume session"'), '續接對話失敗的比對值保持英文'],
    ['值', keep('"Tool permission request failed"'), '工具權限錯誤的比對值保持英文'],
    ['值', keep('this.name="ActionFailed"'), '外掛操作錯誤的 Error.name 保持英文'],
    // 2.1.340：工具結果狀態回傳 "Needs sign-in"，之後用 === 比對決定要不要畫登入卡
    ['值', keepOpt('?"Needs sign-in":"Failed"') && keepRxOpt(/[A-Za-z0-9_$]+==="Needs sign-in"\?/g), '工具結果狀態 "Needs sign-in" 回傳值與比較值保持英文'],
    ['值', keepOpt('["failed","blocked","need sign-in","needed sign-in"'), '工具結果狀態清單保持英文'],
    // 拿 startsWith 比對 CLI 送來的訊息開頭，再換成介面自己的說明
    ['值', keepOpt('"The window reloaded during plan mode","The editor restarted its extensions during plan mode"]'), '規劃模式中斷訊息的比對前綴保持英文'],
    // 2.1.353：沙箱封鎖清單改寫進工具結果，之後用 /^Blocked by the sandbox:$/m 判斷，兩邊都要維持英文
    ['值', keepOpt('Blocked by the sandbox:`') && keepOpt('/^Blocked by the sandbox:$|'), '沙箱封鎖標題與比對它的正規式保持英文'],
    // 2.1.353：沙箱詢問的對象名稱拿 "Docker" 比對、詢問結果的期限值 once/session/always 拿來選字
    ['值', keepOpt('==="Docker"') && keepOpt('?o:"once"}'), '沙箱詢問的比對值保持英文'],

    // ── 反查表：Object.keys(Ml).find((J)=>Ml[J]===$) 以值回推鍵，翻了反查就失效 ──
    ['值', keepRx(/empty_session:"(?:This session has no conversation|That cloud session has no messages) to open here yet./g), '工作階段無法開啟的反查表保持英文'],
    // 表名是 minify 出來的、每次改版都會變，用反向參照比對而不是寫死名字
    ['值', keepRx(/Object\.keys\(([A-Za-z0-9_$]+)\)\.find\(\([A-Za-z0-9_$]+\)=>\1\[[A-Za-z0-9_$]+\]===[A-Za-z0-9_$]+\)/g), '以值回推鍵的反查仍以英文原文比對'],

    // ── 用量修正（usage fix）的比較值與內部錯誤 ──────────────
    ['值', keep('startsWith("/effort ")'), '送出用量修正前比對的 /effort 前綴保持英文'],
    ['值', keep('Error("fix withdrawn")'), '用量修正已撤回的內部 Error 訊息保持英文'],
    ['值', keepRx(/==="unknown"/g), '拿 "unknown" 當比較值的位置保持英文'],

    // ── 送給模型的內容 ─────────────────────────────────
    ['值', keep('"[Request interrupted by user]"'), '送給模型的中斷訊息保持英文'],
    ['值', keep('[Request interrupted: the session ended before this agent finished.'), '代理未結束就中斷時送給模型的訊息保持英文'],
    ['值', keep('[Tool call did not complete: the turn was ended'), '送給模型的合成工具結果保持英文'],
    ['值', keep('"The user doesn\'t want to take this action right now. STOP what you are doing'), '拒絕動作時送給模型的指示保持英文'],
    ['值', keep('"Monitor event:"'), '訊息協定標記 Monitor event: 保持英文'],
    ['值', keep('"The user did not answer the questions."'), '問題未作答時送給模型的說明保持英文'],
    ['值', keep('"Your questions have been answered: "'), '問題已作答時送給模型的前綴保持英文'],

    // ── 介面與擴充後端之間的請求代號，翻了後端會回 Unknown request type ──
    ['值', keepRx(/sendRequest\(\{type:"[a-z_]+"/g), '送給擴充後端的請求代號保持英文'],

    // ── 拿來剝前綴的字串：內容由搜尋工具產生，翻了 startsWith 就比不到，前綴會原樣顯示 ──
    ['值', keep('"The search stopped before it finished, most likely at its time limit'), '搜尋中斷前綴保持英文'],

    // ── 截斷標記：用 endsWith 比對，而且旁邊寫死 55＝這串英文的長度，翻了會算錯位置 ──
    ['值', keep('[Message truncated - exceeded 50,000 character limit]'), '訊息截斷標記保持英文'],

    // ── 送給模型的子代理說明（整組，同組其他幾句也在 scanIgnore 裡）──
    ['值', keep('`This agent called ${'), '子代理重複回報的說明保持英文'],

    // ── 憑證來源代碼：IGe() 的 case 標籤，同時也拿來比較（api_key_source／token_source）──
    ['值', keep('case"/login managed key":') && keep('!=="/login managed key"'), '憑證來源代碼 /login managed key 保持英文'],
    ['值', keepRx(/case"claude\.ai":/g) && keepRx(/case"profile":/g) && keepRx(/case"apiKeyHelper":/g), 'IGe 的憑證來源 case 標籤保持英文'],

    // ── 日期格式化：只有「純顯示」的幾處改中文語系，拿來組字串再比較／解析的必須維持 en-US ──
    // Nj() 用 formatToParts 組出 YYYY-MM-DD，之後 slice(0,4) 比年份、整串比是否同一天
    // 2.1.332 起時區參數改成解構後的變數（不再是 X.timeZone），樣式放寬為任意識別字或屬性
    ['值', keepRx(/[A-Za-z0-9_$]+\("en-US",[A-Za-z0-9_$]+\([A-Za-z0-9_$]+,[A-Za-z0-9_$.]+\)\)\.formatToParts/g), '組 YYYY-MM-DD 用的日期格式化維持 en-US'],
    ['值', keep('Intl.NumberFormat("en-US",{style:"currency"'), '貨幣格式化維持 en-US'],

    // ── 品牌名 ────────────────────────────────────────
    ['值', keep('"Amazon Bedrock"') && keep('"Google Vertex AI"') && keep('"Microsoft Foundry"'), '雲端供應商品牌名保持英文'],

    // ── 顯示位置確實翻到 ───────────────────────────────
    ['顯示', n(tw ? '"正在執行啟動勾點"' : '"正在运行启动勾点"') >= 1, '啟動勾點狀態文字已翻譯'],
    // 重設時間的格式函式每次改版都換寫法（2.1.310 的 tj／NC5 → 2.1.312 的 lW），
    // 所以不盯特定譯文，只確認「還沒翻的形狀」一個都不剩。
    ['顯示', !/\)return"soon"/.test(c) && !/`at \$\{[^{}]*\}`/.test(c) && !/`in \$\{[A-Za-z_$][\w$]*\}[mhd]`/.test(c), '重設時間格式已翻譯'],
    // 時間與日期本身也要是中文（週一、下午），否則會出現「重設時間：Mon, Nov 23 8:00 PM」
    // 2.1.335 起日期格式化改成預設參數 (…,n=Date.now(),o="en-US")，兩種寫法擇一即可
    ['顯示', new RegExp(`\\[[A-Za-z0-9_$]+\\],"${LANG}",`).test(c)
        && (new RegExp(`\\("${LANG}",[A-Za-z0-9_$]+\\([A-Za-z0-9_$]+\\?[A-Za-z0-9_$]+:\\{`).test(c)
            || new RegExp(`=Date\\.now\\(\\),[A-Za-z0-9_$]+="${LANG}"\\)`).test(c)), '時間與日期改用中文語系顯示'],
    ['顯示', n(tw ? '概估值 · 僅計入' : '概估值 · 仅计入') >= 1, '用量面板的概估說明已翻譯'],
    ['顯示', n(tw ? '"修正這一項"' : '"修正这一项"') >= 1, '用量修正按鈕已翻譯'],
    ['顯示', n(tw ? '"權限規則"' : '"权限规则"') >= 1, '權限規則標題已翻譯'],
    ['顯示', n(tw ? 'value:"command",label:"指令"' : 'value:"command",label:"命令"') === 1, '勾點類型選項已翻譯'],
    ['顯示', n(tw ? '{allow:"允許",ask:"詢問",deny:"拒絕"}' : '{allow:"允许",ask:"询问",deny:"拒绝"}') === 1, '權限行為標籤已翻譯'],
    ['顯示', n(',"agent")') === 0 && n('"hook":"hooks"') === 0, '代理與勾點數量不再輸出英文單複數'],
    // 2.1.337 起選項改成 Code and conversation（程式碼與對話）
    ['顯示', n(tw ? '"回溯程式碼與對話"' : '"回溯代码与对话"') + n(tw ? 'label:"程式碼與對話"' : 'label:"代码与对话"') === 1, '回溯選項已翻譯'],
    ['顯示', n(tw ? '到剪貼簿`' : '到剪贴板`') === 1, '複製按鈕 aria-label 已翻譯'],
    // 2.1.337 起「點選任務…」改由函式產生：" 個背景任務",X("任務")
    ['顯示', n(tw ? '" 個背景任務 · ' : '" 个后台任务 · ') + n(tw ? '" 個背景任務",' : '" 个后台任务",') === 1, '背景任務標題已翻譯'],
    // 函式名每版會變（2.1.335 是 ok，2.1.337 是 Jm），規則不能寫死
    ['顯示', n('"Safety check",`') === 0, '權限說明的粗體標題已翻譯'],
    ['顯示', n('return"Opened";let') === 0 && n('?"Updated":"Created"') === 0, 'Artifact 工具的結果狀態已翻譯'],
    ['顯示', n('移除 from') === 0, '權限規則移除訊息不再中英混雜'],
    ['顯示', n(tw ? '{title:"沙箱",onClose:' : '{title:"沙箱",onClose:') === 1, '沙箱對話框標題已翻譯'],
    // 2.1.335 起標題改成 Export session（匯出對話階段）
    ['顯示', n(tw ? '{title:"匯出對話",onClose:' : '{title:"导出对话",onClose:') + n(tw ? '{title:"匯出對話階段",onClose:' : '{title:"导出会话阶段",onClose:') === 1, '匯出對話框標題已翻譯'],
    ['顯示', n(tw ? '{title:"狀態",onClose:' : '{title:"状态",onClose:') === 1, '狀態對話框標題已翻譯'],
    // 2.1.335 起欄位標題多了 role:"heading","aria-level":4
    ['顯示', n(tw ? 'formLabel,children:"擴充功能"' : 'formLabel,children:"扩展"') + n(tw ? '"aria-level":4,children:"擴充功能"' : '"aria-level":4,children:"扩展"') === 1, 'Claude in Chrome 對話框欄位已翻譯'],
    ['顯示', n(tw ? '的安全防護機制標記了' : '的安全防护机制标记了') >= 2, '安全防護訊息已翻譯'],
    ['顯示', n('你可能是第一次') === 3, '安全防護「第一次遇到」三句已翻譯'],
    ['顯示', n('invisible characters`') === 0, '隱藏字元提示已翻譯'],
    ['顯示', n(tw ? '"info",["檢視"]' : '"info",["查看"]') >= 1 && n('"info",["View"]') === 0, '通知的檢視按鈕已翻譯'],
    ['顯示', n(tw ? '"已封存的對話階段"' : '"已归档的会话"') === 1, '對話階段清單的已封存分組已翻譯'],
    ['顯示', n(tw ? '"它無法載入。"' : '"它无法加载。"') === 1, '外掛載入失敗的預設說明已翻譯'],
    ['顯示', n(tw ? '它的語言伺服器 ' : '它的语言服务器 ') >= 4, '語言伺服器錯誤句已翻譯'],
    ['顯示', n(tw ? '"儲存報告"' : '"保存报告"') === 1, '意見回饋存檔按鈕已翻譯'],
    ['顯示', n(tw ? '"書籤"' : '"书签"') >= 1, '書籤面板已翻譯'],
    ['顯示', n(tw ? '"為所有人解除安裝"' : '"为所有人卸载"') === 1, '外掛解除安裝對話框已翻譯'],
    // 按鈕翻成中文後，拿標籤判斷危險操作的正規式也要認得中文，否則紅色樣式與焦點保護會失效
    ['值', !/\/\^\((?:Clear\|Confirm\|)?Delete\|Remove\|Uninstall\)\\b\//.test(c), '危險按鈕判斷式認得中文標籤'],
    // 狀態字的值拿來 === 比對，只能在畫出來的那一刻換成中文
    ['值', keepRxOpt(/return"Not run";if\(/g) && keepRxOpt(/\.signIn\?"Needs sign-in":"Failed"/g), '工具狀態字的比對值保持英文'],
    ['顯示', n(tw ? '({Failed:"失敗",Blocked:"已封鎖"' : '({Failed:"失败",Blocked:"已拦截"') >= 4, '工具狀態字顯示時換成中文'],
];

let bad = 0;
console.log('--- ' + LANG + (TAG ? ' @ ' + TAG : '') + ' ---');
for (const [kind, ok, msg] of checks) {
    if (!ok) bad++;
    console.log('  ' + (ok ? 'OK  ' : 'FAIL') + ' [' + kind + '] ' + msg);
}
console.log(`  => ${checks.length} 項，${bad ? bad + ' 項失敗' : '全部通過'}`);
process.exit(bad ? 1 : 0);
