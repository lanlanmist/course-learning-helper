// ==UserScript==
// @name         course-learning-helper
// @namespace    course-learning-helper
// @version      3.3.3
// @description  培训平台自动学课助手
// @author       Rewritten
// @match        https://jnftc.jnbank.com.cn/**
// @icon         https://www.google.com/s2/favicons?sz=64&domain=jnbank.com.cn
// @grant GM_setValue
// @grant GM_getValue
// @grant GM_deleteValue
// @grant GM_addValueChangeListener
// @grant GM_removeValueChangeListener
// @grant GM_openInTab
// @grant unsafeWindow
// @grant window.close
// @grant window.focus
// @grant GM_download
// @noframes
// @run-at document-start
// ==/UserScript==

(function () {
    'use strict';

    // 只在顶层窗口运行：考试页等页面含多个同域 iframe，避免每个 frame 都注入一个面板
    if (window.top !== window.self) return;

    const SK = 'cch_';
    const TAG = '[Course Learning Helper]';
    const VERSION = '3.3.3';
    const HOST = `${location.protocol}//${location.host}`;

    const Phase = {
        IDLE: 'idle',
        RUNNING: 'running',
        DONE: 'done',
    };

    const CONFIG = {
        comment:            'Good',   // 评价文字（最多100字）
        rating:             5,        // 打分数值（1-5）
        heartbeatInterval:  1000,     // 视频心跳间隔(ms)
        waitAfterInject:    8,        // 注入后等待秒数（让心跳上报生效）
        pageWaitMs:         8000,     // 等待页面元素出现的超时(ms)
        videoTimeoutSec:    75,       // 课程页等待视频完成的超时(秒)
        courseTimeoutSec:   150,      // 列表页等待单门课程结束的总超时(秒)
        examTimeoutSec:     180,      // 列表页等待自动考试完成的总超时(秒)
        maxPageFlips:       50,       // 单个专题最多翻页次数
        maxLogs:            500,      // 本地日志保留条数
    };

    const STATE_KEYS = [
        'phase', 'subjects', 'subjectIdx', 'processedTitles', 'skippedTitles',
        'currentCourse', 'currentCourseTitle', 'currentCourseUrl',
        'pendingVerify', 'pageFlipCount', 'emptyListCount', 'savedTabIndex',
        'stats', 'runId', 'courseListUrl',
        'evt_videoResult', 'evt_courseResult', 'evt_examResult',
        'examTask', 'examAttemptedTitles', 'examAttemptedNames',
        // 3.1.x 遗留字段
        'videoDone', 'courseDone', 'needsExam', 'ratingDone', 'injectCount',
        'tabSwitchPhase', 'switchedToUnlearned',
    ];

    // ╔══════════════════════════════════════════╗
    // ║           基 础 工 具                     ║
    // ╚══════════════════════════════════════════╝
    function gs(key, def) {
        try {
            const v = GM_getValue(SK + key, undefined);
            return v === undefined ? def : v;
        } catch (e) { return def; }
    }
    function ss(key, val) {
        try { GM_setValue(SK + key, val); } catch (e) {}
    }
    function sd(key) {
        try { GM_deleteValue(SK + key); } catch (e) {}
    }
    function clearAll() {
        STATE_KEYS.forEach(sd);
    }
    function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

    async function waitFor(fn, timeout = 5000, interval = 150) {
        const start = Date.now();
        while (Date.now() - start < timeout) {
            try {
                const v = await fn();
                if (v) return v;
            } catch (e) {}
            await wait(interval);
        }
        return null;
    }

    function waitForBody(timeout = 10000) {
        return new Promise(resolve => {
            const start = Date.now();
            const check = () => {
                if (document.body || document.querySelector('frameset')) return resolve(true);
                if (Date.now() - start >= timeout) return resolve(false);
                setTimeout(check, 30);
            };
            check();
        });
    }

    function waitForDomComplete(timeout = 8000) {
        return new Promise(resolve => {
            if (document.readyState === 'complete' || document.readyState === 'interactive') return resolve(true);
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(true); } };
            window.addEventListener('load', finish, { once: true });
            setTimeout(() => {
                if (done) return;
                if (document.readyState === 'complete' || document.readyState === 'interactive') finish();
                else resolve(document.readyState !== 'loading');
            }, timeout);
        });
    }

    function normTitle(t) {
        return String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
    }
    function safeStringify(v) {
        try { return JSON.stringify(v); } catch (e) { return String(v); }
    }
    function formatArg(a) {
        if (typeof a === 'string') return a;
        if (a instanceof Error) return a.stack || a.message;
        if (a && typeof a === 'object') return safeStringify(a);
        return String(a);
    }
    function timeStr(d = new Date()) {
        return d.toLocaleTimeString();
    }

    // ╔══════════════════════════════════════════╗
    // ║           日 志（含文件导出）             ║
    // ╚══════════════════════════════════════════╝
    function fileLog(level, args) {
        const line = `[${timeStr()}] ${level ? level + ' ' : ''}${args.map(formatArg).join(' ')}`;
        try {
            let logs = GM_getValue(SK + 'logBuffer', []);
            if (!Array.isArray(logs)) logs = [];
            logs.push(line);
            if (logs.length > CONFIG.maxLogs) logs.splice(0, logs.length - CONFIG.maxLogs);
            GM_setValue(SK + 'logBuffer', logs);
        } catch (e) {}
    }
    function log(...a)   { console.log(TAG, ...a); fileLog('', a); }
    function warn(...a)  { console.warn(TAG, ...a); fileLog('[WARN]', a); }
    function error(...a) { console.error(TAG, ...a); fileLog('[ERROR]', a); }

    function exportLogs() {
        const now = new Date();
        const pad = n => String(n).padStart(2, '0');
        const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        const filename = `CourseLearningHelper_${ts}.txt`;
        let content = '';
        try {
            const logs = GM_getValue(SK + 'logBuffer', []);
            content = Array.isArray(logs) ? logs.join('\n') : '';
        } catch (e) { content = '读取日志失败'; }
        const header = [
            `# Course Learning Helper v${VERSION}`,
            `# Exported: ${now.toLocaleString()}`,
            `# Page: ${location.href}`,
            `# Phase: ${gs('phase', Phase.IDLE)}`,
            '',
        ].join('\n');
        content = header + content;
        try {
            if (typeof GM_download === 'function') {
                GM_download({
                    url: 'data:text/plain;charset=utf-8,' + encodeURIComponent(content),
                    name: filename,
                    onload: () => console.log(TAG, '日志已导出:', filename),
                    onerror: (e) => console.warn(TAG, '日志导出失败:', e),
                });
                return;
            }
        } catch (e) {}
        try {
            const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = filename;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        } catch (e) { warn('导出日志失败', e); }
    }

    // ╔══════════════════════════════════════════╗
    // ║      页 面 上 下 文 辅 助 脚 本           ║
    // ║  仅在 data-cch-active=1 时拦截弹窗等      ║
    // ╚══════════════════════════════════════════╝
    const PAGE_HELPER_CODE = `
(function () {
    if (window.__cchPageHelperInstalled) return;
    window.__cchPageHelperInstalled = true;

    var nativeAlert = window.alert;
    var nativeConfirm = window.confirm;
    var nativeOpen = window.open;
    var currentOnBeforeUnload = null;

    function isActive() {
        try {
            var root = document.documentElement;
            return !!(root && root.getAttribute('data-cch-active') === '1');
        } catch (e) { return false; }
    }

    function persistAlert(msg, kind) {
        try {
            var root = document.documentElement;
            if (!root) return;
            var text = String(msg == null ? '' : msg);
            root.setAttribute('data-cch-last-alert', text.slice(0, 500));
            root.setAttribute('data-cch-last-alert-at', String(Date.now()));
            root.setAttribute('data-cch-last-alert-kind', kind);
        } catch (e) {}
    }

    window.alert = function (msg) {
        if (isActive()) {
            persistAlert(msg, 'alert');
            console.log('[Course Learning Helper] 拦截 alert:', msg);
            return;
        }
        return nativeAlert.apply(window, arguments);
    };

    window.confirm = function (msg) {
        if (isActive()) {
            persistAlert('[confirm] ' + String(msg == null ? '' : msg), 'confirm');
            console.log('[Course Learning Helper] 自动确认 confirm:', msg);
            return true;
        }
        return nativeConfirm.apply(window, arguments);
    };

    try {
        Object.defineProperty(window, 'onbeforeunload', {
            configurable: true,
            get: function () { return isActive() ? null : currentOnBeforeUnload; },
            set: function (val) {
                if (isActive()) {
                    console.log('[Course Learning Helper] 拦截 onbeforeunload 设置');
                    return;
                }
                currentOnBeforeUnload = val;
            }
        });
    } catch (e) {}

    var origAddEventListener = window.addEventListener;
    window.addEventListener = function (type, listener, options) {
        if (isActive() && type === 'beforeunload') {
            console.log('[Course Learning Helper] 拦截 beforeunload 监听器');
            return;
        }
        return origAddEventListener.call(window, type, listener, options);
    };

    // 考试辅助页如果被 window.open 到页面内的隐藏 iframe（如 hidFrame），
    // 该 iframe 不会注入脚本，确认框/后续跳转都拦不住；改为记为失败，交给顶层兜底打开
    function isExamHelperUrl(u) {
        return /(chkexam\.aspx|examcreate\.ashx)/i.test(String(u || ''));
    }
    function isFrameTarget(name) {
        var n = String(name == null ? '' : name);
        if (!n) return false;
        try {
            var els = document.querySelectorAll('iframe[name], frame[name]');
            for (var i = 0; i < els.length; i++) {
                if (els[i].getAttribute('name') === n) return true;
            }
        } catch (e) {}
        return false;
    }

    // 记录 window.open 是否被浏览器拦截，供脚本兜底用
    window.open = function (url, name, features) {
        var win = null;
        var u = String(url == null ? '' : url);
        var blockFrame = isActive() && isExamHelperUrl(u) && isFrameTarget(name);
        if (blockFrame) {
            try { console.log('[Course Learning Helper] 拦截考试页进入隐藏 iframe:', name, u); } catch (e) {}
        } else {
            try {
                win = nativeOpen.apply(window, arguments);
            } catch (e) { win = null; }
        }
        try {
            if (isActive()) {
                var root = document.documentElement;
                if (root) {
                    root.setAttribute('data-cch-last-open', JSON.stringify({
                        url: u,
                        ok: !!win,
                        ts: Date.now(),
                        blockedFrame: blockFrame ? String(name == null ? '' : name) : ''
                    }));
                }
            }
        } catch (e) {}
        return win;
    };

    function isVisible(el) {
        if (!el || !el.isConnected) return false;
        try {
            var cs = window.getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
            var rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        } catch (e) { return false; }
    }

    function isDialogLike(el) {
        if (!el) return false;
        try {
            var cls = (typeof el.className === 'string' ? el.className : '') + ' ' + (el.id || '');
            if (/layui-layer|layer-dialog|layer-confirm|layer-msg|modal|dialog|popup|confirm|messagebox|swal|jconfirm|el-message/i.test(cls)) return true;
            if (el.getAttribute && el.getAttribute('role') === 'dialog') return true;
        } catch (e) {}
        return false;
    }

    // 仅处理弹窗内的"离开"，以及评价提交期间短暂开启的"确定/确认"
    function scanDialogs() {
        if (!isActive()) return;
        var autoUntil = 0;
        try {
            autoUntil = parseFloat(document.documentElement.getAttribute('data-cch-autoconfirm-until') || '0') || 0;
        } catch (e) {}
        var autoConfirm = Date.now() < autoUntil;
        var containers = document.querySelectorAll('[class*="layer"], [class*="modal"], [class*="dialog"], [class*="popup"], [class*="confirm"], [class*="swal"], [role="dialog"]');
        for (var i = 0; i < containers.length; i++) {
            var c = containers[i];
            if (!isDialogLike(c) || !isVisible(c)) continue;
            var btns = c.querySelectorAll('button, a, input[type="button"], input[type="submit"], [role="button"]');
            for (var j = 0; j < btns.length; j++) {
                var btn = btns[j];
                if (btn.getAttribute('data-cch-clicked')) continue;
                if (!isVisible(btn)) continue;
                var text = String(btn.textContent || btn.value || '').replace(/\\s+/g, ' ').trim();
                var shouldClick = false;
                if (text === '离开' || text === 'Leave' || text === '离开页面' || text === '离开网站') shouldClick = true;
                else if (autoConfirm && /^(确定|确认|是|好的|OK|Ok|ok)$/.test(text)) shouldClick = true;
                if (!shouldClick) continue;
                btn.setAttribute('data-cch-clicked', '1');
                console.log('[Course Learning Helper] 自动点击弹窗按钮:', text);
                try { btn.click(); } catch (e) {}
                return;
            }
        }
    }

    setInterval(function () {
        try { if (isActive()) scanDialogs(); } catch (e) {}
    }, 350);

    try { document.documentElement.setAttribute('data-cch-helper-ready', '1'); } catch (e) {}
})();
    `;

    // 在 PAGE_HELPER 尚未注入（如 chkExam 内联脚本在解析期就调用 confirm/window.open）之前，
    // 直接在 unsafeWindow 上做最小拦截（仅运行中生效）
    function installEarlyPageGuards() {
        try {
            if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;
            const uw = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : null;
            if (!uw || uw.__cchEarlyGuards) return;
            uw.__cchEarlyGuards = true;
            uw.__cchEarlyGuardActive = true;
            const nativeAlert = uw.alert;
            const nativeConfirm = uw.confirm;
            const nativeOpen = uw.open;
            const setAttr = (name, val) => {
                try {
                    const root = uw.document && uw.document.documentElement;
                    if (root) root.setAttribute(name, val);
                } catch (e) {}
            };
            uw.alert = function (msg) {
                if (uw.__cchEarlyGuardActive === false) {
                    try { return nativeAlert.apply(uw, arguments); } catch (e) { return undefined; }
                }
                const text = String(msg == null ? '' : msg);
                setAttr('data-cch-last-alert', text.slice(0, 500));
                setAttr('data-cch-last-alert-at', String(Date.now()));
                setAttr('data-cch-last-alert-kind', 'alert');
                try { console.log('[Course Learning Helper] 拦截 alert:', text); } catch (e) {}
            };
            uw.confirm = function (msg) {
                if (uw.__cchEarlyGuardActive === false) {
                    try { return nativeConfirm.apply(uw, arguments); } catch (e) { return false; }
                }
                const text = String(msg == null ? '' : msg);
                setAttr('data-cch-last-alert', ('[confirm] ' + text).slice(0, 500));
                setAttr('data-cch-last-alert-at', String(Date.now()));
                setAttr('data-cch-last-alert-kind', 'confirm');
                try { console.log('[Course Learning Helper] 自动确认 confirm:', text); } catch (e) {}
                return true;
            };
            uw.open = function (url, name, features) {
                const u = String(url == null ? '' : url);
                const frameName = String(name == null ? '' : name);
                let blockFrame = false;
                if (uw.__cchEarlyGuardActive !== false && /(chkexam\.aspx|examcreate\.ashx)/i.test(u) && frameName) {
                    try {
                        const frames = uw.document ? uw.document.querySelectorAll('iframe[name], frame[name]') : [];
                        for (const el of frames) {
                            if (el.getAttribute('name') === frameName) { blockFrame = true; break; }
                        }
                    } catch (e) {}
                }
                if (blockFrame) {
                    try { console.log('[Course Learning Helper] 拦截考试页进入隐藏 iframe:', frameName, u); } catch (e) {}
                    if (uw.__cchEarlyGuardActive !== false) {
                        setAttr('data-cch-last-open', JSON.stringify({ url: u, ok: false, ts: Date.now(), blockedFrame: frameName }));
                    }
                    return null;
                }
                let win = null;
                try { win = nativeOpen.apply(uw, arguments); } catch (e) { win = null; }
                if (uw.__cchEarlyGuardActive !== false) {
                    setAttr('data-cch-last-open', JSON.stringify({ url: u, ok: !!win, ts: Date.now() }));
                }
                return win;
            };
        } catch (e) {}
    }

    function setEarlyGuardActive(on) {
        try {
            const uw = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : null;
            if (uw && uw.__cchEarlyGuards) uw.__cchEarlyGuardActive = !!on;
        } catch (e) {}
    }

    function injectPageHelper() {
        const target = document.documentElement;
        if (!target) return false;
        if (target.getAttribute('data-cch-helper-injected') === '1') return true;
        if (gs('phase', Phase.IDLE) === Phase.RUNNING) {
            target.setAttribute('data-cch-active', '1');
        }
        target.setAttribute('data-cch-helper-injected', '1');
        const s = document.createElement('script');
        s.textContent = PAGE_HELPER_CODE;
        target.appendChild(s);
        s.remove();
        const ok = target.getAttribute('data-cch-helper-ready') === '1';
        if (!ok) console.warn(TAG, '页面上下文注入可能被 CSP 拦截');
        return true;
    }

    function injectPageHelperWhenReady() {
        if (injectPageHelper()) return;
        try {
            const mo = new MutationObserver(() => {
                if (document.documentElement) {
                    mo.disconnect();
                    injectPageHelper();
                }
            });
            mo.observe(document, { childList: true, subtree: true });
        } catch (e) {}
        setTimeout(injectPageHelper, 0);
        setTimeout(injectPageHelper, 50);
        setTimeout(injectPageHelper, 300);
    }
    installEarlyPageGuards();
    injectPageHelperWhenReady();

    function setPageActive(on) {
        try {
            const root = document.documentElement;
            if (!root) return;
            if (on) root.setAttribute('data-cch-active', '1');
            else root.removeAttribute('data-cch-active');
        } catch (e) {}
        setEarlyGuardActive(on);
    }

    function setAutoConfirm(ms) {
        try {
            const root = document.documentElement;
            if (!root) return;
            if (ms > 0) root.setAttribute('data-cch-autoconfirm-until', String(Date.now() + ms));
            else root.removeAttribute('data-cch-autoconfirm-until');
        } catch (e) {}
    }

    function getLastAlert() {
        try {
            const root = document.documentElement;
            const msg = root.getAttribute('data-cch-last-alert');
            const ts = parseInt(root.getAttribute('data-cch-last-alert-at') || '0', 10);
            const kind = root.getAttribute('data-cch-last-alert-kind') || '';
            return msg ? { msg, ts, kind } : null;
        } catch (e) { return null; }
    }

    function getLastOpen() {
        try {
            const raw = document.documentElement.getAttribute('data-cch-last-open');
            return raw ? JSON.parse(raw) : null;
        } catch (e) { return null; }
    }

    function readSession(key) {
        try {
            const raw = sessionStorage.getItem(key);
            return raw ? JSON.parse(raw) : null;
        } catch (e) { return null; }
    }
    function writeSession(key, val) {
        try { sessionStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
    }
    function removeSession(key) {
        try { sessionStorage.removeItem(key); } catch (e) {}
    }

    // ╔══════════════════════════════════════════╗
    // ║      跨 标 签 页 事 件（GM 存储）         ║
    // ╚══════════════════════════════════════════╝
    function emitEvent(name, payload) {
        const evt = {
            id: Date.now().toString(36) + '_' + Math.random().toString(36).slice(2),
            ts: Date.now(),
            payload,
        };
        ss('evt_' + name, evt);
        log(`发出事件 ${name}`, payload);
    }

    function listenEvent(name, handler, filter) {
        const key = SK + 'evt_' + name;
        let alive = true;
        let lastId = null;
        const listenerId = GM_addValueChangeListener(key, (k, oldV, newV) => {
            if (!alive || !newV || typeof newV !== 'object' || !newV.id) return;
            if (newV.id === lastId) return;
            lastId = newV.id;
            if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;
            if (filter && !filter(newV.payload)) {
                log(`忽略不匹配的 ${name} 事件`, newV.payload);
                return;
            }
            Promise.resolve()
                .then(() => handler(newV.payload, newV))
                .catch(e => error(`处理 ${name} 事件异常`, e));
        });
        return function unlisten() {
            if (!alive) return;
            alive = false;
            try { GM_removeValueChangeListener(listenerId); } catch (e) {}
        };
    }

    // ╔══════════════════════════════════════════╗
    // ║           页 面 类 型 判 断               ║
    // ╚══════════════════════════════════════════╝
    const url = location.href.toLowerCase();
    const isSubjectList   = url.includes('mydutylist.aspx');
    const isSubjectDetail = url.includes('dutyshow.aspx');
    const isCourseDetail  = url.includes('layer_courseinfo.aspx');
    const isVideoPage     = url.includes('onlineread.aspx');
    const isExamMain      = url.includes('myexam/aspnet/exammain.aspx');
    const isExamMessage   = url.includes('myexam/aspnet/exammessage.aspx');
    const isChkExam       = url.includes('/myexam/chkexam.aspx');
    const isExamCreate    = url.includes('/myexam/aspnet/examcreate.ashx');
    const isExamHelper    = isChkExam || isExamCreate;

    let pageUnloading = false;
    try {
        window.addEventListener('pagehide', () => { pageUnloading = true; });
    } catch (e) {}

    // 考试主页 ExamMain.aspx 是 frameset，顶层 body 不参与布局；面板需挂载到同域子 frame
    function collectFramesetHosts() {
        const out = [];
        const tryFrame = (fw, name) => {
            try {
                const fd = fw && fw.document;
                if (!fd || !fd.body) return null;
                const href = String(fw.location.href || '');
                if (!href || href === 'about:blank') return null;
                const w = Number(fw.innerWidth) || 0;
                const h = Number(fw.innerHeight) || 0;
                return { name, doc: fd, win: fw, w, h };
            } catch (e) { return null; }
        };
        for (const name of ['mainFrame', 'topFrame', 'postFrame']) {
            try {
                const el = document.getElementsByName(name)[0];
                if (!el) continue;
                const r = tryFrame(el.contentWindow, name);
                if (r) out.push(r);
            } catch (e) {}
        }
        try {
            for (let i = 0; i < window.frames.length; i++) {
                const fw = window.frames[i];
                if (out.some(c => c.win === fw)) continue;
                let nm = '';
                try { nm = fw.name || ''; } catch (e) {}
                const r = tryFrame(fw, nm || ('frame' + i));
                if (r) out.push(r);
            }
        } catch (e) {}
        return out;
    }

function findFramesetHost(loose) {
        const list = collectFramesetHosts();
        if (!list.length) return null;
        const main = list.find(c => c.name === 'mainFrame');
        // ExamMain 的 topFrame 只有几十像素高，挂进去面板会被裁掉；必须等 mainFrame 加载并完成布局
        if (main) {
            if (loose || (main.w >= 200 && main.h >= 120)) return { doc: main.doc, win: main.win };
            return null;
        }
        list.sort((a, b) => (b.w * b.h) - (a.w * a.h));
        return { doc: list[0].doc, win: list[0].win };
    }

    async function waitForPanelHost(timeout = 15000) {
        if (!document.querySelector('frameset')) return true;
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            if (findFramesetHost()) return true;
            await wait(100);
        }
        return false;
    }
    // ╔══════════════════════════════════════════╗
    // ║             浮 动 面 板                   ║
    // ╚══════════════════════════════════════════╝
    const Panel = {
        el: null, statusEl: null, progressEl: null, logEl: null, testModeEl: null, headerEl: null,
        hostDoc: null, hostWin: null,
        phaseListenerBound: false, collapsed: false, examBusy: false, examDone: false,
        customWidth: null, customHeight: null,

        create() {
            if (this.el) return;
            try {
                const savedSize = gs('panelSize', null);
                if (savedSize && typeof savedSize === 'object') {
                    this.customWidth = Number(savedSize.width) > 0 ? Number(savedSize.width) : null;
                    this.customHeight = Number(savedSize.height) > 0 ? Number(savedSize.height) : null;
                }
            } catch (e) {}
            let hostDoc = document, hostWin = window;
            try {
                if (document.querySelector('frameset')) {
                    const host = findFramesetHost(true);
                    if (host) { hostDoc = host.doc; hostWin = host.win; }
                }
            } catch (e) {}
            this.hostDoc = hostDoc;
            this.hostWin = hostWin;
            this.el = hostDoc.createElement('div');
            this.el.id = 'cch-panel';
            this.el.style.cssText = `
                position:fixed; top:12px; left:12px; right:auto; z-index:999999;
                background:#1a1a2e; color:#e0e0e0; padding:16px 20px;
                border-radius:10px; font:14px/1.6 monospace; width:380px;
                box-shadow:0 4px 24px rgba(0,0,0,.5);
                max-height:85vh; box-sizing:border-box;
                display:flex; flex-direction:column; overflow:hidden;
            `;
            this.el.innerHTML = `
                <div id="cch-header" style="font-size:16px;font-weight:bold;color:#00d4ff;margin-bottom:8px;cursor:move;user-select:none;display:flex;align-items:center;justify-content:space-between;gap:8px;">
                    <span>Course Learning Helper v${VERSION}</span>
                    <button id="cch-collapse" title="折叠面板" style="padding:2px 8px;background:#333;color:#ccc;border:none;border-radius:4px;cursor:pointer;font-size:12px;font-weight:normal;">折叠</button>
                </div>
                <div id="cch-body" style="display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow:hidden;">
                    <div id="cch-status" style="font-size:14px;">就绪</div>
                    <div id="cch-progress" style="color:#888;font-size:12px;margin:6px 0;"></div>
                    <div id="cch-log" style="flex:1 1 auto;min-height:80px;overflow-y:auto;font-size:12px;color:#bbb;margin:8px 0;border-top:1px solid #333;padding-top:8px;user-select:text;"></div>
                    <label id="cch-testmode-wrap" style="display:block;margin:8px 0;font-size:13px;color:#aaa;cursor:pointer;user-select:none;">
                        <input type="checkbox" id="cch-testmode" style="margin-right:6px;cursor:pointer;">
                        测试模式（不切换标签页，直接刷当前列表）
                    </label>
                    <button id="cch-exam" style="display:none;width:100%;margin-top:10px;padding:8px;background:#2ecc71;color:#000;border:none;border-radius:5px;cursor:pointer;font-weight:bold;font-size:14px;">
                        一键填入正确答案
                    </button>
                    <div id="cch-run-row" style="display:flex;gap:8px;margin-top:10px;">
                        <button id="cch-start" style="flex:1;padding:8px;background:#00d4ff;color:#000;border:none;border-radius:5px;cursor:pointer;font-weight:bold;font-size:14px;">
                            开始刷课
                        </button>
                        <button id="cch-stop" style="flex:1;padding:8px;background:#ff4757;color:#fff;border:none;border-radius:5px;cursor:pointer;font-weight:bold;font-size:14px;display:none;">
                            停止
                        </button>
                        <button id="cch-reset" style="padding:8px 14px;background:#555;color:#fff;border:none;border-radius:5px;cursor:pointer;font-size:14px;">
                            重置
                        </button>
                        <button id="cch-export" style="padding:8px 14px;background:#2d2;color:#000;border:none;border-radius:5px;cursor:pointer;font-size:14px;">
                            导出日志
                        </button>
                    </div>
                </div>
                <div id="cch-mini-header" style="display:none;font-size:16px;font-weight:bold;color:#00d4ff;margin-bottom:8px;cursor:move;user-select:none;align-items:center;">
                    <span>Course Learning Helper v${VERSION}</span>
                </div>
                <div id="cch-mini" style="display:none;align-items:center;gap:8px;">
                    <button id="cch-mini-start" style="padding:6px 14px;background:#00d4ff;color:#000;border:none;border-radius:5px;cursor:pointer;font-weight:bold;font-size:13px;">
                        开始
                    </button>
                    <button id="cch-mini-stop" style="padding:6px 14px;background:#ff4757;color:#fff;border:none;border-radius:5px;cursor:pointer;font-weight:bold;font-size:13px;display:none;">
                        停止
                    </button>
                    <button id="cch-expand" title="展开面板" style="padding:6px 10px;background:#555;color:#fff;border:none;border-radius:5px;cursor:pointer;font-size:13px;">
                        展开
                    </button>
                </div>
                <div class="cch-resize" data-dir="n" title="拖动调整高度" style="position:absolute;top:0;left:12px;right:12px;height:6px;cursor:ns-resize;z-index:20;"></div>
                <div class="cch-resize" data-dir="s" title="拖动调整高度" style="position:absolute;bottom:0;left:12px;right:12px;height:6px;cursor:ns-resize;z-index:20;"></div>
                <div class="cch-resize" data-dir="w" title="拖动调整宽度" style="position:absolute;left:0;top:12px;bottom:12px;width:6px;cursor:ew-resize;z-index:20;"></div>
                <div class="cch-resize" data-dir="e" title="拖动调整宽度" style="position:absolute;right:0;top:12px;bottom:12px;width:6px;cursor:ew-resize;z-index:20;"></div>
                <div class="cch-resize" data-dir="nw" style="position:absolute;left:0;top:0;width:14px;height:14px;cursor:nwse-resize;z-index:21;"></div>
                <div class="cch-resize" data-dir="ne" style="position:absolute;right:0;top:0;width:14px;height:14px;cursor:nesw-resize;z-index:21;"></div>
                <div class="cch-resize" data-dir="sw" style="position:absolute;left:0;bottom:0;width:14px;height:14px;cursor:nesw-resize;z-index:21;"></div>
                <div class="cch-resize" data-dir="se" style="position:absolute;right:0;bottom:0;width:14px;height:14px;cursor:nwse-resize;z-index:21;"></div>
            `;
            hostDoc.body.appendChild(this.el);

            this.statusEl   = this.el.querySelector('#cch-status');
            this.progressEl = this.el.querySelector('#cch-progress');
            this.logEl      = this.el.querySelector('#cch-log');
            this.testModeEl = this.el.querySelector('#cch-testmode');
            this.headerEl   = this.el.querySelector('#cch-header');

            this.testModeEl.checked = gs('testMode', false);
            this.testModeEl.addEventListener('change', () => {
                ss('testMode', this.testModeEl.checked);
            });
            if (!this.phaseListenerBound) {
                this.phaseListenerBound = true;
                GM_addValueChangeListener(SK + 'testMode', (key, oldVal, newVal) => {
                    if (this.testModeEl && this.testModeEl.checked !== newVal) {
                        this.testModeEl.checked = !!newVal;
                    }
                });
            }

            this.el.querySelector('#cch-start').onclick = () => this.onStart();
            this.el.querySelector('#cch-stop').onclick  = () => this.onStop();
            this.el.querySelector('#cch-reset').onclick = () => this.onReset();
            this.el.querySelector('#cch-export').onclick = () => exportLogs();
            this.el.querySelector('#cch-mini-start').onclick = () => this.onStart();
            this.el.querySelector('#cch-mini-stop').onclick  = () => this.onStop();
            const examBtn = this.el.querySelector('#cch-exam');
            examBtn.onclick = () => this.onExamAutoAnswer();
            const testWrap = this.el.querySelector('#cch-testmode-wrap');
            if (isExamMain) {
                examBtn.style.display = 'block';
                if (testWrap) testWrap.style.display = 'none';
            }
            const collapseBtn = this.el.querySelector('#cch-collapse');
            collapseBtn.onclick = (e) => { e.stopPropagation(); this.setCollapsed(true); };
            collapseBtn.addEventListener('mousedown', (e) => e.stopPropagation());
            this.el.querySelector('#cch-expand').onclick = () => this.setCollapsed(false);

            // 标题栏和折叠栏都可拖拽；折叠栏里的按钮仍可正常点击，位移超过阈值才计为拖动
            const setupDrag = (el, opts) => {
                if (!el) return;
                const ignoreSelector = opts && opts.ignoreSelector;
                let dragging = false, moved = false, ox = 0, oy = 0, sx = 0, sy = 0;
                const onMove = (e) => {
                    if (!dragging) return;
                    if (!moved) {
                        if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) < 4) return;
                        moved = true;
                    }
                    this.el.style.left = (e.clientX - ox) + 'px';
                    this.el.style.top  = (e.clientY - oy) + 'px';
                    this.el.style.right = 'auto';
                };
                const onUp = () => {
                    if (!dragging) return;
                    dragging = false;
                    hostWin.removeEventListener('mousemove', onMove, true);
                    hostWin.removeEventListener('mouseup', onUp, true);
                    if (moved) {
                        // 拖动结束后吞掉本次 click，避免松手时误触按钮
                        const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
                        el.addEventListener('click', swallow, true);
                        setTimeout(() => el.removeEventListener('click', swallow, true), 50);
                    }
                };
                el.addEventListener('mousedown', (e) => {
                    if (e.button !== 0) return;
                    if (ignoreSelector && e.target && e.target.closest && e.target.closest(ignoreSelector)) return;
                    dragging = true; moved = false;
                    sx = e.clientX; sy = e.clientY;
                    ox = e.clientX - this.el.offsetLeft;
                    oy = e.clientY - this.el.offsetTop;
                    hostWin.addEventListener('mousemove', onMove, true);
                    hostWin.addEventListener('mouseup', onUp, true);
                    e.preventDefault();
                });
            };
            setupDrag(this.headerEl, { ignoreSelector: '#cch-collapse' });
            setupDrag(this.el.querySelector('#cch-mini-header'));
            this.setupResize();

            this.setCollapsed(!!gs('panelCollapsed', false));
        },

        setupResize() {
            if (!this.el) return;
            const panel = this.el;
            const evWin = this.hostWin || window;
            const MIN_W = 280, MIN_H = 180;
            const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
            panel.querySelectorAll('.cch-resize').forEach((handle) => {
                handle.addEventListener('mousedown', (e) => {
                    if (e.button !== 0 || this.collapsed) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const dir = handle.getAttribute('data-dir') || '';
                    const rect = panel.getBoundingClientRect();
                    const sx = e.clientX, sy = e.clientY;
                    const hasW = dir.includes('w'), hasE = dir.includes('e');
                    const hasN = dir.includes('n'), hasS = dir.includes('s');
                    const onMove = (ev) => {
                        const dx = ev.clientX - sx, dy = ev.clientY - sy;
                        if (hasW || hasE) {
                            let newLeft = rect.left;
                            let newWidth = rect.width;
                            if (hasW) {
                                newLeft = clamp(rect.left + dx, 0, rect.right - MIN_W);
                                newWidth = rect.right - newLeft;
                            } else {
                                newWidth = clamp(rect.width + dx, MIN_W, Math.max(MIN_W, evWin.innerWidth - rect.left));
                            }
                            panel.style.left = newLeft + 'px';
                            panel.style.right = 'auto';
                            panel.style.width = Math.round(newWidth) + 'px';
                            this.customWidth = Math.round(newWidth);
                        }
                        if (hasN || hasS) {
                            let newTop = rect.top;
                            let newHeight = rect.height;
                            if (hasN) {
                                newTop = clamp(rect.top + dy, 0, rect.bottom - MIN_H);
                                newHeight = rect.bottom - newTop;
                            } else {
                                newHeight = clamp(rect.height + dy, MIN_H, Math.max(MIN_H, evWin.innerHeight - rect.top));
                            }
                            panel.style.top = newTop + 'px';
                            panel.style.height = Math.round(newHeight) + 'px';
                            panel.style.maxHeight = 'none';
                            this.customHeight = Math.round(newHeight);
                        }
                    };
                    const onUp = () => {
                        evWin.removeEventListener('mousemove', onMove, true);
                        evWin.removeEventListener('mouseup', onUp, true);
                        ss('panelSize', { width: this.customWidth, height: this.customHeight });
                    };
                    evWin.addEventListener('mousemove', onMove, true);
                    evWin.addEventListener('mouseup', onUp, true);
                });
            });
        },

        setCollapsed(collapsed) {
            this.collapsed = !!collapsed;
            ss('panelCollapsed', this.collapsed);
            if (!this.el) return;
            const header = this.el.querySelector('#cch-header');
            const body = this.el.querySelector('#cch-body');
            const miniHeader = this.el.querySelector('#cch-mini-header');
            const mini = this.el.querySelector('#cch-mini');
            if (header) header.style.display = this.collapsed ? 'none' : 'flex';
            if (body) body.style.display = this.collapsed ? 'none' : 'flex';
            if (miniHeader) miniHeader.style.display = this.collapsed ? 'flex' : 'none';
            if (mini) mini.style.display = this.collapsed ? 'flex' : 'none';
            this.el.querySelectorAll('.cch-resize').forEach((h) => {
                h.style.display = this.collapsed ? 'none' : 'block';
            });
            this.el.style.padding = this.collapsed ? '8px 10px' : '16px 20px';
            if (this.collapsed) {
                this.el.style.width = 'auto';
                this.el.style.height = 'auto';
                this.el.style.maxHeight = '85vh';
            } else {
                this.el.style.width = (this.customWidth || 380) + 'px';
                if (this.customHeight) {
                    this.el.style.height = this.customHeight + 'px';
                    this.el.style.maxHeight = 'none';
                } else {
                    this.el.style.height = '';
                    this.el.style.maxHeight = '85vh';
                }
            }
            this.syncRunButtons();
        },

        syncRunButtons() {
            if (!this.el) return;
            const running = gs('phase', Phase.IDLE) === Phase.RUNNING;
            const setDisp = (sel, show) => {
                const b = this.el.querySelector(sel);
                if (b) b.style.display = show ? '' : 'none';
            };
            setDisp('#cch-start', !running);
            setDisp('#cch-stop', running);
            setDisp('#cch-mini-start', !running);
            setDisp('#cch-mini-stop', running);
            const runRow = this.el.querySelector('#cch-run-row');
            if (runRow && isExamMain) runRow.style.display = 'none';
        },

        appendLine(text, color) {
            if (!this.logEl) return;
            const d = (this.hostDoc || document).createElement('div');
            d.textContent = text;
            if (color) d.style.color = color;
            d.style.marginBottom = '2px';
            this.logEl.appendChild(d);
            this.logEl.scrollTop = this.logEl.scrollHeight;
        },

        addLog(t, opts) {
            this.appendLine(`[${timeStr()}] ${t}`);
            if (!opts || opts.file !== false) fileLog('', [t]);
        },

        addRawLine(line) {
            this.appendLine(line);
        },

        loadRecentLogs() {
            if (!this.logEl) return;
            try {
                const logs = GM_getValue(SK + 'logBuffer', []);
                if (!Array.isArray(logs) || !logs.length) return;
                this.appendLine('── 最近日志 ──', '#00d4ff');
                for (const line of logs.slice(-80)) this.appendLine(line);
            } catch (e) {}
        },

        setStatus(t) {
            if (this.statusEl) this.statusEl.textContent = t;
            log(t);
        },
        setProgress(t) {
            if (this.progressEl) this.progressEl.textContent = t || '';
        },
        isTestMode() {
            if (this.testModeEl) return this.testModeEl.checked;
            return !!gs('testMode', false);
        },

        showStop() {
            this.syncRunButtons();
        },
        showStart() {
            this.syncRunButtons();
        },

        onStart() {
            if (isExamMain) {
                this.setStatus('当前是考试页，请点击“一键填入正确答案”（不会自动提交）');
                return;
            }
            if (isCourseDetail || isVideoPage) {
                this.setStatus('请在首页、专题列表或课程列表页点击开始');
                this.addLog('⚠ 课程页/视频页无法直接开始，请回到首页或列表页');
                return;
            }
            clearAll();
            ss('phase', Phase.RUNNING);
            ss('stats', { processed: 0, skipped: 0 });
            setPageActive(true);
            this.showStop();
            this.setProgress('');
            if (isSubjectDetail) {
                const title = normTitle(document.title) || '当前专题';
                ss('subjects', [{ url: location.href, title }]);
                ss('subjectIdx', 0);
            }
            Router.start();
        },

        async onExamAutoAnswer() {
            // 考试页手动按钮：只按标准答案填入，不自动提交
            return this.solveExam(false);
        },

        async solveExam(autoSubmit) {
            if (!isExamMain) return null;
            if (this.examBusy) return null;
            if (autoSubmit && this.examDone) return null;
            this.examBusy = true;
            const manualLabel = '一键填入正确答案';
            const btn = this.el && this.el.querySelector('#cch-exam');
            const setBtn = (text, disabled) => {
                if (!btn) return;
                btn.textContent = text;
                btn.disabled = !!disabled;
                btn.style.opacity = disabled ? '0.6' : '1';
                btn.style.cursor = disabled ? 'default' : 'pointer';
            };
            setBtn(autoSubmit ? '自动答题中...' : '正在填入答案...', true);
            try {
                const r = await ExamSolver.run({ submit: !!autoSubmit });
                if (autoSubmit) {
                    if (r && r.submitted) {
                        this.examDone = true;
                        setBtn('已自动提交答卷', true);
                        const task = gs('examTask', null);
                        if (task && ['entry', 'opening', 'exam'].includes(task.stage)) {
                            task.stage = 'submitted';
                            task.submittedAt = Date.now();
                            ss('examTask', task);
                        }
                    } else {
                        setBtn(manualLabel, false);
                    }
                } else {
                    if (r && r.filled) setBtn('已填入正确答案（可重填）', false);
                    else setBtn(manualLabel, false);
                }
                return r;
            } catch (e) {
                error('考试答题异常', e);
                this.addLog('⚠ 考试答题异常: ' + ((e && e.message) || e));
                this.setStatus(autoSubmit ? '自动答题失败' : '填入答案失败');
                setBtn(manualLabel, false);
                return null;
            } finally {
                this.examBusy = false;
            }
        },

        onStop() {
            clearWatchdog();
            cleanupExamFlow();
            if (courseResultUnlisten) {
                courseResultUnlisten();
                courseResultUnlisten = null;
            }
            ss('phase', Phase.IDLE);
            sd('examTask');
            setPageActive(false);
            this.showStart();
            this.setProgress('');
            this.setStatus('已停止');
        },

        onReset() {
            clearWatchdog();
            cleanupExamFlow();
            if (courseResultUnlisten) {
                courseResultUnlisten();
                courseResultUnlisten = null;
            }
            setPageActive(false);
            clearAll();
            sd('logBuffer');
            this.showStart();
            this.setProgress('');
            this.setStatus('已重置');
            if (this.logEl) this.logEl.innerHTML = '';
            this.renderGuide();
        },

        renderGuide() {
            if (!this.logEl) return;
            const guide = [
                '═══ 操作指南 ═══',
                '',
                '1. 登录后停在任意平台页面（首页/专题列表/课程列表均可）',
                '2. 点击"开始刷课"，脚本会自动：',
                '   · 从首页自动进入 专题学习/当前专题 列表',
                '   · 扫描专题并逐个进入',
                '   · 自动切到"未学的"标签并扫描课程',
                '   · 打开课程页 → 点击学习 → 视频页注入心跳',
                '   · 视频完成后检查“课后考试”栏，有未考过的考试项（按考试名称匹配）则自动答题并提交',
                '   · 再自动评价并关闭课程页',
                '   · 回到列表刷新，验证课程是否真的消失',
                '3. 本轮已考过的考试（按考试名称匹配）不会重复考试',
                '4. 当前专题处理完 → 自动进入下一专题 → 全部完成',
                '5. 考试页：刷课进程遇到考试会自动答题并提交；手动进入考试页时，点击“一键填入正确答案”仅填入答案、不会自动提交',
                '',
                '═══ 注意事项 ═══',
                '',
                '· 自动考试完成后自动刷新列表复核，若课程仍未消失则跳过并继续下一门',
                '· 运行中可随时点"停止"中断',
                '· 如需重新开始，点"重置"后再点"开始刷课"',
                '· 测试模式只刷当前可见列表，不跨专题、不翻页',
            ];
            for (const line of guide) {
                this.appendLine(line, line.startsWith('═') ? '#00d4ff' : '');
            }
        },
    };

    // ╔══════════════════════════════════════════╗
    // ║          列 表 / 标 签 辅 助               ║
    // ╚══════════════════════════════════════════╝
    function isElementShown(el) {
        if (!el) return false;
        try {
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') return false;
            return el.getClientRects().length > 0;
        } catch (e) { return false; }
    }

    function getVisibleTabIndex() {
        const tabs = document.querySelectorAll('.tab li a');
        for (let i = 0; i < tabs.length; i++) {
            const li = tabs[i].closest('li');
            const cls = ((li && li.className) || '') + ' ' + (tabs[i].className || '');
            if (/(^|\s)(on|active|cur|current)(\s|$)/i.test(cls)) return i;
        }
        return null;
    }

    function findTabIndexByText(keyword) {
        const tabs = document.querySelectorAll('.tab li');
        for (let i = 0; i < tabs.length; i++) {
            if (normTitle(tabs[i].textContent).includes(keyword)) return i;
        }
        const anchors = document.querySelectorAll('.tab li a');
        for (let i = 0; i < anchors.length; i++) {
            if (normTitle(anchors[i].textContent).includes(keyword)) return i;
        }
        return null;
    }

    function switchTab(index) {
        try {
            if (typeof unsafeWindow.ChangeTab === 'function') {
                unsafeWindow.ChangeTab(index);
                return true;
            }
        } catch (e) { warn('ChangeTab 调用失败', e); }
        const tabs = document.querySelectorAll('.tab li a');
        if (tabs[index]) {
            try { tabs[index].click(); return true; } catch (e) {}
        }
        const lis = document.querySelectorAll('.tab li');
        if (lis[index]) {
            try { lis[index].click(); return true; } catch (e) {}
        }
        return false;
    }

    function restoreVisibleTab() {
        const tabIndex = gs('savedTabIndex', null);
        if (tabIndex !== null && tabIndex !== undefined) {
            log(`恢复 tab 索引: ${tabIndex}`);
            const ok = switchTab(Number(tabIndex));
            sd('savedTabIndex');
            return ok;
        }
        return false;
    }

    async function ensureUnlearnedTab() {
        const idx = findTabIndexByText('未学');
        const targetIdx = idx === null ? 1 : idx;
        const current = getVisibleTabIndex();
        if (current === targetIdx) return 'ready';
        log(`切换"未学的"标签 (index=${targetIdx}, current=${current})`);
        if (!switchTab(targetIdx)) {
            log('未找到可切换的标签，尝试直接读取 #ul-2');
            return 'failed';
        }
        // ChangeTab/链接点击会触发 ASP.NET postback 整页刷新，等待新页面接管，
        // 避免旧页面在刷新前继续执行 processCourseList 造成误判
        await wait(250);
        const unloading = await waitFor(() => pageUnloading || null, 1500, 100);
        if (unloading || pageUnloading) {
            log('切换标签触发页面刷新，等待新页面接管');
            return 'reloading';
        }
        await waitFor(() => {
            const ul = document.getElementById('ul-2');
            return ul && isElementShown(ul) && (getVisibleTabIndex() === targetIdx || getVisibleTabIndex() === null);
        }, 3000, 150);
        await wait(400);
        return 'ready';
    }

    function getVisibleListUl() {
        const uls = document.querySelectorAll('ul.listimg1.layer-kecheng');
        for (const ul of uls) {
            if (isElementShown(ul)) return ul;
        }
        for (const ul of uls) {
            const st = ul.getAttribute('style') || '';
            if (st.includes('display:block') || st.includes('display: block')) return ul;
        }
        return null;
    }

    function getListContext() {
        if (Panel.isTestMode()) return getVisibleListUl();
        return document.getElementById('ul-2');
    }

    async function waitForListLoaded() {
        await waitForDomComplete(8000);
        await waitFor(() => {
            const ul = getListContext();
            if (!ul) return false;
            if (ul.querySelectorAll(':scope > li').length > 0) return true;
            return isElementShown(ul);
        }, 4000, 150);
        // 若列表通过 AJAX 延迟渲染，再短暂等一下
        await waitFor(() => {
            const ul = getListContext();
            return ul && ul.querySelectorAll(':scope > li').length > 0;
        }, 1500, 150);
        await wait(200);
    }

    function extractCourseUrl(link) {
        const onclick = link.getAttribute('onclick') || '';
        let path = null;
        let m = onclick.match(/window\.open\(\s*['"]([^'"]+)['"]/i)
             || onclick.match(/\bopen\(\s*['"]([^'"]+)['"]/i)
             || onclick.match(/['"]([^'"]+\.aspx[^'"]*)['"]/i);
        if (m) path = m[1].replace(/&amp;/g, '&').replace(/\\\//g, '/');
        if (path) {
            try {
                return path.startsWith('http') ? new URL(path).href : new URL(path, location.href).href;
            } catch (e) {
                return path.startsWith('/') ? HOST + path : HOST + '/' + path;
            }
        }
        if (link.href && !/^javascript:/i.test(link.href) && link.href !== '#') return link.href;
        return '';
    }

    function scrapeCourses() {
        const courses = [];
        const seen = new Set();
        const ul = getListContext();
        if (!ul) {
            log('未找到课程列表容器');
            return courses;
        }
        const items = ul.querySelectorAll(':scope > li');
        for (const item of items) {
            const tds = item.querySelectorAll('td');
            if (tds.length < 2) continue;
            const title = normTitle(tds[1] && tds[1].textContent);
            const link = (tds[0] && tds[0].querySelector('a')) || item.querySelector('a');
            if (!title || !link) continue;
            const courseUrl = extractCourseUrl(link);
            if (!courseUrl) continue;
            const dedupKey = title + '|' + courseUrl;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            courses.push({ title, url: courseUrl });
        }
        return courses;
    }

    function getListSignature() {
        return scrapeCourses().map(c => c.title + '|' + c.url).join('\n');
    }

    function isClickableEnabled(el) {
        if (!el) return false;
        if (el.disabled) return false;
        if ((el.getAttribute('aria-disabled') || '') === 'true') return false;
        const cls = typeof el.className === 'string' ? el.className : '';
        if (/(^|\s)disabled(\s|$)/i.test(cls)) return false;
        try {
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        } catch (e) {}
        const tag = el.tagName;
        if (tag === 'A' || tag === 'SPAN' || tag === 'LI') {
            const oc = el.getAttribute('onclick') || '';
            const href = (el.getAttribute('href') || '').trim();
            if (oc) return true;
            if (tag === 'A' && href) {
                if (/^javascript:/i.test(href)) {
                    const code = href.replace(/^javascript:/i, '').trim();
                    if (!code || code === ';' || code === '#' || /^void\(0\);?$/i.test(code)) return false;
                    return true;
                }
                return href !== '#';
            }
            return false;
        }
        return true;
    }

    // ╔══════════════════════════════════════════╗
    // ║          专 题 列 表 页 处 理             ║
    // ╚══════════════════════════════════════════╝
    function scrapeSubjects() {
        const subjects = [];
        const seen = new Set();
        const containers = document.querySelectorAll('#lblCurrDuty > div > div');
        for (const div of containers) {
            const link = div.querySelector('.Duty a') || div.querySelector('a[href]');
            if (!link) continue;
            const innerDivs = div.querySelectorAll('div');
            let title = innerDivs[1] ? normTitle(innerDivs[1].textContent) : '';
            if (!title) title = normTitle(link.getAttribute('title') || link.textContent);
            const href = link.href;
            if (!href || seen.has(href)) continue;
            seen.add(href);
            subjects.push({ url: href, title: title || href });
        }
        if (!subjects.length) {
            // 兜底：只接受指向 DutyShow 的链接，避免误抓导航链接
            const links = document.querySelectorAll('#lblCurrDuty a[href*="dutyshow" i], #lblCurrDuty a[onclick*="dutyshow" i]');
            for (const link of links) {
                const href = link.href;
                if (!href || /^javascript:/i.test(href) || seen.has(href)) continue;
                const text = normTitle(link.getAttribute('title') || link.textContent);
                if (!text) continue;
                seen.add(href);
                subjects.push({ url: href, title: text });
            }
        }
        return subjects;
    }

    async function handleSubjectList() {
        if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;

        const existing = gs('subjects', []);
        if (Array.isArray(existing) && existing.length) {
            const idx = gs('subjectIdx', 0);
            if (idx >= existing.length) { finishAll(); return; }
            Panel.addLog(`恢复进度：打开专题 ${idx + 1}/${existing.length}: ${existing[idx].title}`);
            location.href = existing[idx].url;
            return;
        }

        Panel.setStatus('扫描专题列表...');
        await waitForDomComplete(CONFIG.pageWaitMs);
        const subjects = await waitFor(() => {
            const list = scrapeSubjects();
            return list.length ? list : null;
        }, CONFIG.pageWaitMs, 250);

        if (!subjects) {
            Panel.addLog('⚠ 未找到专题列表，请确认已登录且页面已加载');
            stopRun('未找到专题列表，已停止');
            return;
        }

        ss('subjects', subjects);
        ss('subjectIdx', 0);
        ss('processedTitles', []);
        ss('skippedTitles', []);
        ss('examAttemptedTitles', []);
        ss('examAttemptedNames', []);
        ss('pageFlipCount', 0);
        sd('pendingVerify');
        sd('examTask');
        Panel.addLog(`找到 ${subjects.length} 个专题`);
        Panel.addLog(`→ 打开: ${subjects[0].title}`);
        ss('courseListUrl', subjects[0].url);
        location.href = subjects[0].url;
    }

    // ╔══════════════════════════════════════════╗
    // ║        专 题 详 情 / 课 程 列 表          ║
    // ╚══════════════════════════════════════════╝
    function sameCourseUrl(expected, actual) {
        if (!expected) return true;
        try {
            const a = new URL(expected, location.href);
            const b = new URL(actual, location.href);
            if (a.pathname.toLowerCase() !== b.pathname.toLowerCase()) return false;
            const normParams = (u) => {
                const entries = [...u.searchParams.entries()]
                    .filter(([k]) => !/^(t|ts|_|r|random|timestamp|time)$/i.test(k))
                    .map(([k, v]) => k.toLowerCase() + '=' + v.toLowerCase())
                    .sort();
                return entries.join('&');
            };
            const pa = normParams(a);
            const pb = normParams(b);
            if (pa === pb) return true;
            if (!pa || !pb) return true;
            return false;
        } catch (e) { return true; }
    }

    function markProcessed(title, detail) {
        const key = normTitle(title);
        const processed = (gs('processedTitles', []) || []).map(normTitle);
        if (!processed.includes(key)) {
            processed.push(key);
            ss('processedTitles', processed);
            const stats = gs('stats', { processed: 0, skipped: 0 });
            stats.processed = (stats.processed || 0) + 1;
            ss('stats', stats);
        }
        Panel.addLog(`✓ "${title}" 完成${detail ? ' (' + detail + ')' : ''}`);
    }

    function markSkipped(title, reason) {
        const key = normTitle(title);
        const skipped = (gs('skippedTitles', []) || []).map(normTitle);
        if (!skipped.includes(key)) {
            skipped.push(key);
            ss('skippedTitles', skipped);
            const stats = gs('stats', { processed: 0, skipped: 0 });
            stats.skipped = (stats.skipped || 0) + 1;
            ss('stats', stats);
        }
        Panel.addLog(`⚠ "${title}" 跳过：${reason || '未完成'}`);
    }

    function isCourseStillUnlearned(title) {
        const key = normTitle(title);
        return scrapeCourses().some(c => normTitle(c.title) === key);
    }

    function stopRun(message) {
        clearWatchdog();
        cleanupExamFlow();
        if (courseResultUnlisten) {
            courseResultUnlisten();
            courseResultUnlisten = null;
        }
        ss('phase', Phase.IDLE);
        sd('examTask');
        setPageActive(false);
        Panel.showStart();
        Panel.setProgress('');
        Panel.setStatus(message || '已停止');
    }

    function finishAll(message) {
        const stats = gs('stats', { processed: 0, skipped: 0 });
        clearWatchdog();
        cleanupExamFlow();
        if (courseResultUnlisten) {
            courseResultUnlisten();
            courseResultUnlisten = null;
        }
        ss('phase', Phase.DONE);
        sd('examTask');
        setPageActive(false);
        Panel.showStart();
        Panel.setProgress('');
        Panel.setStatus(message || '全部完成！');
        Panel.addLog(`处理结束：完成 ${stats.processed || 0} 门，跳过 ${stats.skipped || 0} 门`);
    }

    // ╔══════════════════════════════════════════╗
    // ║        课 程 结 果 / 看 门 狗             ║
    // ╚══════════════════════════════════════════╝
    let watchdogTimer = null;
    let courseResultUnlisten = null;
    let examResultUnlisten = null;
    let pendingExamWait = null;
    let currentTabHandle = null;
    let listProcessing = false;

    function clearWatchdog() {
        if (watchdogTimer) {
            clearTimeout(watchdogTimer);
            watchdogTimer = null;
        }
    }

    function cleanupExamFlow() {
        if (examResultUnlisten) {
            examResultUnlisten();
            examResultUnlisten = null;
        }
        if (pendingExamWait) {
            const waitObj = pendingExamWait;
            pendingExamWait = null;
            try { waitObj.finish({ ok: false, message: 'stopped' }); } catch (e) {}
        }
    }

    function closeCurrentTab() {
        try {
            if (currentTabHandle && typeof currentTabHandle.close === 'function') currentTabHandle.close();
        } catch (e) {}
        currentTabHandle = null;
    }

    function openCourseTab(targetUrl) {
        try {
            if (typeof GM_openInTab === 'function') {
                const tab = GM_openInTab(targetUrl, { active: true, insert: true, setParent: true });
                log('通过 GM_openInTab 打开课程页');
                return tab || {};
            }
        } catch (e) { warn('GM_openInTab 失败，回退 window.open', e); }
        try {
            const w = window.open(targetUrl, '_blank');
            log('通过 window.open 打开课程页');
            return w || null;
        } catch (e) {
            warn('window.open 失败', e);
            return null;
        }
    }

    function listenForCourseResult(target) {
        if (courseResultUnlisten) {
            courseResultUnlisten();
            courseResultUnlisten = null;
        }
        const targetKey = normTitle(target.title);
        courseResultUnlisten = listenEvent('courseResult', (payload) => {
            const incomingKey = normTitle(payload && (payload.title || payload.key));
            if (incomingKey !== targetKey) {
                log('忽略其他课程的完成信号', payload);
                return;
            }
            onCourseFinished(target, payload);
        });
    }

    function onCourseFinished(target, payload) {
        if (courseResultUnlisten) {
            courseResultUnlisten();
            courseResultUnlisten = null;
        }
        clearWatchdog();
        // 优先由列表页关闭脚本打开的课程页，避免子页面 window.close 被策略拦截
        closeCurrentTab();
        const result = { ok: !!(payload && payload.ok), reason: (payload && payload.reason) || '' };
        ss('pendingVerify', {
            title: target.title,
            url: target.url,
            result,
            examChecked: !!(payload && payload.examChecked),
            examAttempts: (payload && payload.examAttempts) || [],
            examFail: !!(payload && payload.examFail),
        });
        Panel.addLog(result.ok
            ? '✓ 课程流程结束，刷新列表验证...'
            : `⚠ 课程未完成(${result.reason || '未知'})，刷新列表验证...`);
        setTimeout(() => {
            if (gs('phase', Phase.IDLE) === Phase.RUNNING) location.reload();
        }, 400);
    }

    function startCourseWatchdog(target) {
        clearWatchdog();
        watchdogTimer = setTimeout(() => {
            watchdogTimer = null;
            if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;
            const cur = gs('currentCourse', null);
            if (!cur || normTitle(cur.title) !== normTitle(target.title)) return;
            const activeExam = gs('examTask', null);
            if (activeExam) {
                const taskKey = normTitle(activeExam.courseKey || activeExam.key || activeExam.title || '');
                const stageOk = ['entry', 'opening', 'exam', 'submitted', 'done'].includes(activeExam.stage);
                const within = Date.now() - (activeExam.startedAt || 0) < (CONFIG.examTimeoutSec + 120) * 1000;
                if (taskKey === normTitle(target.title) && stageOk && within) {
                    log('当前课程正在自动考试或等待考试收尾，延长课程超时等待');
                    startCourseWatchdog(target);
                    return;
                }
            }
            warn(`课程处理超时: ${target.title}`);
            Panel.addLog(`⚠ 处理超时(${CONFIG.courseTimeoutSec}s): ${target.title}，跳过`);
            if (courseResultUnlisten) {
                courseResultUnlisten();
                courseResultUnlisten = null;
            }
            closeCurrentTab();
            ss('pendingVerify', { title: target.title, url: target.url, result: { ok: false, reason: 'timeout' } });
            if (gs('phase', Phase.IDLE) === Phase.RUNNING) location.reload();
        }, CONFIG.courseTimeoutSec * 1000);
    }

    // ╔══════════════════════════════════════════╗
    // ║        自 动 考 试 结 果 / 看 门 狗         ║
    // ╚══════════════════════════════════════════╝
    function listenForExamResult(target) {
        cleanupExamFlow();
        const targetCourseKey = normTitle(target.courseKey || target.key || target.title);
        const targetExamKey = normTitle(target.examKey || '');
        examResultUnlisten = listenEvent('examResult', (payload) => {
            const p = payload || {};
            const incomingKey = normTitle(p.examKey || p.examName || p.key || p.title);
            const incomingCourse = normTitle(p.courseKey || p.courseTitle || p.title || p.key);
            const matchExam = !!targetExamKey && (incomingKey === targetExamKey || normTitle(p.examName) === targetExamKey);
            const matchCourse = !!targetCourseKey && (incomingCourse === targetCourseKey || incomingKey === targetCourseKey);
            if (!matchExam && !matchCourse) {
                log('忽略其他课程的考试结果信号', p);
                return;
            }
            onExamFinished(target, p);
        });
    }

    function onExamFinished(target, payload) {
        cleanupExamFlow();
        clearWatchdog();
        closeCurrentTab();
        const ok = !!(payload && payload.ok);
        const score = payload && payload.score != null ? payload.score : null;
        ss('pendingVerify', {
            title: target.title,
            url: target.url,
            result: { ok: true, reason: ok ? 'exam-ok' : 'exam-fail' },
            examDone: true,
        });
        Panel.addLog(ok
            ? `✓ 考试已提交完成${score != null ? '（' + score + ' 分）' : ''}，刷新列表验证...`
            : `⚠ 考试未成功(${(payload && payload.message) || '未知'})，刷新列表验证...`);
        setTimeout(() => {
            if (gs('phase', Phase.IDLE) === Phase.RUNNING) location.reload();
        }, 500);
    }

    function startExamWatchdog(target) {
        clearWatchdog();
        watchdogTimer = setTimeout(() => {
            watchdogTimer = null;
            if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;
            const task = gs('examTask', null);
            if (!task || normTitle(task.key || task.title) !== normTitle(target.title)) return;
            warn(`自动考试超时: ${target.title}`);
            Panel.addLog(`⚠ 自动考试超时(${CONFIG.examTimeoutSec}s): ${target.title}，跳过`);
            cleanupExamFlow();
            closeCurrentTab();
            sd('examTask');
            ss('pendingVerify', {
                title: target.title, url: target.url,
                result: { ok: false, reason: 'exam-timeout' }, examDone: true,
            });
            if (gs('phase', Phase.IDLE) === Phase.RUNNING) location.reload();
        }, CONFIG.examTimeoutSec * 1000);
    }

    async function startExamFlow(pending) {
        const title = pending.title;
        const key = normTitle(title);
        const attempted = (gs('examAttemptedTitles', []) || []).map(normTitle);
        if (!attempted.includes(key)) {
            attempted.push(key);
            ss('examAttemptedTitles', attempted);
        }
        Panel.setStatus(`需考试: ${title}`);
        Panel.addLog(`→ 课程需考试，自动进入考试流程: ${title}`);
        ss('currentCourse', { title, url: pending.url, key, startedAt: Date.now() });
        ss('currentCourseTitle', title);
        ss('currentCourseUrl', pending.url);
        ss('examTask', { title, key, url: pending.url, stage: 'entry', startedAt: Date.now() });
        listenForExamResult({ title, url: pending.url });
        startExamWatchdog({ title, url: pending.url });
        currentTabHandle = openCourseTab(pending.url);
        if (!currentTabHandle) {
            warn('自动考试：打开课程页失败');
            cleanupExamFlow();
            clearWatchdog();
            sd('examTask');
            markSkipped(title, '需考试但无法打开课程页');
            await wait(300);
            if (gs('phase', Phase.IDLE) === Phase.RUNNING) location.reload();
            return false;
        }
        return true;
    }

    async function handleSubjectDetail() {
        if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;
        log(`handleSubjectDetail 开始 | URL=${location.href}`);
        ss('courseListUrl', location.href);

        let subjects = gs('subjects', []);
        let idx = gs('subjectIdx', 0);
        if (!Array.isArray(subjects) || !subjects.length) {
            const h1 = document.querySelector('.show_top1 h1');
            subjects = [{ url: location.href, title: normTitle(h1 && h1.textContent) || normTitle(document.title) || '当前专题' }];
            ss('subjects', subjects);
            ss('subjectIdx', 0);
            idx = 0;
        } else if (subjects[idx]) {
            subjects[idx].url = location.href;
            ss('subjects', subjects);
        }
        const subjectTitle = (subjects[idx] && subjects[idx].title) || '';
        Panel.setStatus(`专题 ${idx + 1}/${subjects.length}: ${subjectTitle}`);

        await waitForDomComplete(CONFIG.pageWaitMs);
        if (Panel.isTestMode()) {
            const switched = restoreVisibleTab();
            if (switched) {
                await wait(300);
                const unloading = await waitFor(() => pageUnloading || null, 1500, 100);
                if (unloading || pageUnloading) {
                    log('恢复标签触发页面刷新，等待新页面接管');
                    return;
                }
            }
            await wait(1200);
        } else {
            const tabState = await ensureUnlearnedTab();
            if (tabState === 'reloading') return;
        }
        await waitForListLoaded();
        await processCourseList();
    }

    async function processCourseList() {
        if (listProcessing) {
            log('processCourseList 重入，忽略');
            return;
        }
        listProcessing = true;
        try {
            await _processCourseList();
        } catch (e) {
            error('processCourseList 异常', e);
            Panel.addLog('处理课程列表出错: ' + (e && e.message ? e.message : e));
            stopRun('处理课程列表出错，已停止');
        } finally {
            listProcessing = false;
        }
    }

    async function _processCourseList() {
        if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;

        // 1) 验证上一门课程是否真的完成（课程是否从"未学的"消失）
        const pending = gs('pendingVerify', null);
        if (pending && pending.title) {
            let stillThere = isCourseStillUnlearned(pending.title);
            if (stillThere && pending.result && pending.result.ok) {
                await wait(1200);
                stillThere = isCourseStillUnlearned(pending.title);
            }
            const pendingKey = normTitle(pending.title);
            if (stillThere) {
                const attempted = (gs('examAttemptedTitles', []) || []).map(normTitle);
                const canAutoExam = !!(pending.result && pending.result.ok)
                    && !pending.examDone
                    && !pending.examChecked
                    && !attempted.includes(pendingKey);
                if (canAutoExam) {
                    sd('pendingVerify');
                    Panel.addLog('课程仍在未学列表，自动开始补检考试...');
                    await startExamFlow(pending);
                    return;
                }
                let reason;
                if (pending.examDone) {
                    reason = '已完成考试但课程仍在未学列表(未通过/待更新)';
                } else if (pending.examChecked) {
                    reason = pending.examFail
                        ? '考试未成功或课程仍在未学列表'
                        : '已完成课后考试检查但课程仍在未学列表(未通过/待更新)';
                } else if (pending.result && pending.result.ok) {
                    reason = '仍在未学列表(需考试/未完成)';
                } else {
                    reason = `课程未完成(${(pending.result && pending.result.reason) || '未知'})`;
                }
                markSkipped(pending.title, reason);
            } else {
                markProcessed(pending.title, pending.result && pending.result.reason);
            }
            const task = gs('examTask', null);
            if (task && normTitle(task.key || task.title) === pendingKey) sd('examTask');
            sd('pendingVerify');
        }

        // 2) 扫描当前列表
        if (!Panel.isTestMode()) {
            const ul = getListContext();
            if (!ul || !isElementShown(ul)) {
                Panel.addLog('⚠ "未学的"列表未显示，尝试切换标签...');
                const tabState = await ensureUnlearnedTab();
                if (tabState === 'reloading') return;
                if (tabState !== 'ready') {
                    stopRun('无法切换到"未学的"标签');
                    return;
                }
                await waitForListLoaded();
            }
        }
        const courses = scrapeCourses();
        Panel.addLog(`当前页 ${courses.length} 门课程 (${Panel.isTestMode() ? '测试模式' : '未学的'})`);

        if (!courses.length) {
            if (Panel.isTestMode()) {
                finishAll('测试模式：所有课程已刷完');
                return;
            }
            Panel.addLog('该专题"未学的"列表为空，进入下一专题');
            await goToNextSubject();
            return;
        }

        const processed = (gs('processedTitles', []) || []).map(normTitle);
        const skipped = (gs('skippedTitles', []) || []).map(normTitle);
        const allDone = new Set([...processed, ...skipped]);
        const target = courses.find(c => !allDone.has(normTitle(c.title))) || null;

        if (!target) {
            if (Panel.isTestMode()) {
                finishAll('测试模式：所有课程已刷完');
                return;
            }
            const flipped = await goToNextPage();
            if (flipped) {
                if (pageUnloading) {
                    log('翻页触发页面跳转，等待新页面接管');
                    return;
                }
                await wait(400);
                if (gs('phase', Phase.IDLE) === Phase.RUNNING) {
                    await _processCourseList();
                }
            } else {
                Panel.addLog('✓ 该专题所有课程已处理');
                await goToNextSubject();
            }
            return;
        }

        // 3) 打开目标课程
        Panel.setStatus(`处理: ${target.title}`);
        Panel.addLog(`→ 打开: ${target.title}`);
        ss('currentCourse', {
            title: target.title,
            url: target.url,
            key: normTitle(target.title),
            startedAt: Date.now(),
        });
        ss('currentCourseTitle', target.title);
        ss('currentCourseUrl', target.url);

        if (Panel.isTestMode()) {
            const tabIndex = getVisibleTabIndex();
            if (tabIndex !== null) {
                ss('savedTabIndex', tabIndex);
                log(`保存 tab 索引: ${tabIndex}`);
            }
        }

        listenForCourseResult(target);
        startCourseWatchdog(target);
        currentTabHandle = openCourseTab(target.url);

        if (!currentTabHandle) {
            warn('打开课程页失败');
            if (courseResultUnlisten) {
                courseResultUnlisten();
                courseResultUnlisten = null;
            }
            clearWatchdog();
            markSkipped(target.title, '无法打开课程页');
            await wait(300);
            if (gs('phase', Phase.IDLE) === Phase.RUNNING) location.reload();
        }
    }

    async function goToNextPage() {
        // 单页/末页时不必点击（页面上的"下一页"链接始终存在且可点击）
        const pageCountEl = document.getElementById('PageSplit1_LbPageCount');
        const pageIndexEl = document.getElementById('PageSplit1_LbPageIndex');
        if (pageCountEl && pageIndexEl) {
            const total = parseInt(normTitle(pageCountEl.textContent), 10);
            const cur = parseInt(normTitle(pageIndexEl.textContent), 10);
            if (!isNaN(total) && !isNaN(cur) && cur >= total) return false;
        }
        const nextBtn = document.getElementById('PageSplit1_BtnNext')
                     || document.querySelector('.pageNext a, .next a, [id*=Next]');
        if (!nextBtn || !isClickableEnabled(nextBtn)) return false;

        const flips = gs('pageFlipCount', 0) || 0;
        if (flips >= CONFIG.maxPageFlips) {
            warn('翻页次数超限');
            Panel.addLog(`⚠ 翻页次数超过 ${CONFIG.maxPageFlips}，停止本专题翻页`);
            return false;
        }
        ss('pageFlipCount', flips + 1);

        const before = getListSignature();
        log(`翻到下一页 (第 ${flips + 1} 次)`);
        Panel.addLog('翻到下一页');
        try { nextBtn.click(); } catch (e) { warn('点击下一页失败', e); return false; }

        const changed = await waitFor(() => pageUnloading || getListSignature() !== before, 5000, 200);
        if (!changed) {
            warn('翻页后列表未变化');
            return false;
        }
        if (!pageUnloading) await wait(400);
        return true;
    }

    async function goToNextSubject() {
        const subjects = gs('subjects', []);
        let idx = gs('subjectIdx', 0) || 0;
        if (!Array.isArray(subjects) || !subjects.length) {
            finishAll();
            return;
        }
        idx++;
        if (idx >= subjects.length) {
            finishAll();
            return;
        }
        ss('subjectIdx', idx);
        ss('processedTitles', []);
        ss('skippedTitles', []);
        ss('pageFlipCount', 0);
        sd('pendingVerify');
        clearWatchdog();
        Panel.addLog(`→ 下一个专题 (${idx + 1}/${subjects.length}): ${subjects[idx].title}`);
        ss('courseListUrl', subjects[idx].url);
        location.href = subjects[idx].url;
    }

    // ╔══════════════════════════════════════════╗
    // ║        课 程 详 情 页 处 理               ║
    // ╚══════════════════════════════════════════╝
    const COURSE_STAGE_KEY = 'cch_course_stage';
    let finishCourseEmitted = false;

    function readCourseStage() {
        return readSession(COURSE_STAGE_KEY);
    }
    function writeCourseStage(stage, key, extra) {
        writeSession(COURSE_STAGE_KEY, Object.assign({ key, stage, ts: Date.now() }, extra || {}));
    }

    async function closeSelf() {
        try { window.close(); } catch (e) {}
        await wait(1000);
        // 如果页面仍在执行说明 window.close 没生效，用 about:blank 兜底
        try { location.replace('about:blank'); }
        catch (e) { try { location.href = 'about:blank'; } catch (e2) {} }
    }

    async function finishCoursePage(result) {
        if (finishCourseEmitted) return;
        finishCourseEmitted = true;
        const cur = gs('currentCourse', null);
        const title = (cur && cur.title) || gs('currentCourseTitle', '?');
        const myKey = normTitle(title);
        const stage = readCourseStage();
        if (stage && normTitle(stage.key) === myKey) {
            writeCourseStage('done', myKey, {
                examChecked: !!(result && result.examChecked),
                examAttempts: (result && result.examAttempts) || [],
                examFail: !!(result && result.examFail),
            });
        }
        const ok = !!(result && result.ok);
        Panel.addLog(ok
            ? `课程流程完成${result.reason ? ' (' + result.reason + ')' : ''}，通知列表页`
            : `课程未完成：${(result && result.reason) || '未知'}，通知列表页`);
        emitEvent('courseResult', {
            key: myKey,
            title,
            url: (cur && cur.url) || location.href,
            ok,
            reason: (result && result.reason) || '',
            examChecked: !!(result && result.examChecked),
            examAttempts: (result && result.examAttempts) || [],
            examFail: !!(result && result.examFail),
            at: Date.now(),
        });
        await wait(350);
        await closeSelf();
    }

    function attemptFindLearnButton() {
        const withTitle = document.querySelectorAll('[title]');
        for (const el of withTitle) {
            if (el.getAttribute('title') === '学习') {
                return { el, how: 'title=学习' };
            }
        }
        const imgs = document.querySelectorAll('img[alt="学习"], img[title="学习"]');
        if (imgs.length > 0) return { el: imgs[0], how: 'img' };

        const camIcons = document.querySelectorAll('img[src*="camera"], img[src*="video"], img[src*="play"], img[src*="study"]');
        for (const img of camIcons) {
            const parent = img.closest('a, button, span[onclick]') || img;
            if (parent.getAttribute('title') === '学习' || parent.getAttribute('alt') === '学习') {
                return { el: parent, how: 'camera-icon' };
            }
        }
        const clickables = document.querySelectorAll('a[onclick], span[onclick], input[onclick], button[onclick], [onclick*="study"]');
        for (const el of clickables) {
            const oc = el.getAttribute('onclick') || '';
            if (!oc) continue;
            if (/StudyVOnline/i.test(oc)) continue;
            if (/(^|[^\w])Online\s*\(/i.test(oc) || /study/i.test(oc)) {
                return { el, how: 'onclick' };
            }
        }

        return null;
    }

    async function findLearnButton() {
        // 优先 title="学习"，与 3.1.0 选择器保持一致，改为轮询而不是固定等待
        const found = await waitFor(() => attemptFindLearnButton(), CONFIG.pageWaitMs, 250);
        if (found) {
            log(`找到学习按钮 (${found.how}):`, found.el.tagName, found.el.className);
            return found.el;
        }
        warn('未找到学习按钮');
        return null;
    }

    function getExamAttemptedNames() {
        return (gs('examAttemptedNames', []) || []).map(normTitle).filter(Boolean);
    }

    function markExamAttemptedName(examNameOrKey) {
        const key = normTitle(examNameOrKey);
        if (!key) return;
        const list = getExamAttemptedNames();
        if (!list.includes(key)) {
            list.push(key);
            ss('examAttemptedNames', list);
        }
    }

    function collectCourseExamItems() {
        const items = [];
        const els = Array.from(document.querySelectorAll('a[onclick], input[onclick], span[onclick], button[onclick], [onclick*="CreateExam"]'));
        const seen = new Set();
        for (const el of els) {
            if (seen.has(el)) continue;
            const oc = el.getAttribute('onclick') || '';
            const m = oc.match(/CreateExam\s*\(\s*['"]([^'"]+)['"]/i);
            if (!m) continue;
            seen.add(el);
            const tr = el.closest('tr');
            let examName = '';
            if (tr && tr.cells && tr.cells.length) {
                examName = normTitle(tr.cells[0].innerText || tr.cells[0].textContent || '');
            }
            if (!examName) {
                examName = normTitle((tr ? tr.innerText : el.innerText) || '').split(/\s+/)[0] || ('考试_' + m[1]);
            }
            const examKey = normTitle(examName);
            items.push({ el, examId: m[1], examName, examKey, visible: isElementShown(el) });
        }
        return items;
    }

    async function openCourseExamTab() {
        let tab = null;
        const nav = document.getElementById('TabNav');
        if (nav) {
            tab = Array.from(nav.querySelectorAll('a')).find(a => normTitle(a.textContent).includes('课后考试')) || null;
        }
        if (!tab) {
            tab = Array.from(document.querySelectorAll('a')).find(a => normTitle(a.textContent) === '课后考试') || null;
        }
        if (!tab) return null;
        const isOn = /(^|\s)on(\s|$)/.test(tab.className || '');
        if (!isOn) {
            try { tab.click(); } catch (e) { warn('点击“课后考试”标签失败', e); }
            await wait(700);
        } else {
            await wait(150);
        }
        return tab;
    }

    function waitForExamResultEvent(examKey, timeoutMs) {
        return new Promise((resolve) => {
            const targetKey = normTitle(examKey);
            let settled = false;
            let timer = null;
            let unlisten = null;
            const finish = (res) => {
                if (settled) return;
                settled = true;
                if (timer) { clearTimeout(timer); timer = null; }
                if (unlisten) { try { unlisten(); } catch (e) {} unlisten = null; }
                if (pendingExamWait && pendingExamWait.finish === finish) pendingExamWait = null;
                resolve(res || {});
            };
            try {
                unlisten = listenEvent('examResult', (payload) => {
                    const p = payload || {};
                    const incoming = normTitle(p.examKey || p.examName || p.key || p.title);
                    if (targetKey && incoming !== targetKey) {
                        log('忽略其他考试的考试结果信号', p);
                        return;
                    }
                    finish(p);
                });
            } catch (e) {
                finish({ ok: false, message: '监听考试结果失败: ' + ((e && e.message) || e) });
                return;
            }
            timer = setTimeout(() => finish({ ok: false, message: 'exam-timeout' }), Math.max(10000, timeoutMs || CONFIG.examTimeoutSec * 1000));
            pendingExamWait = { finish };
        });
    }

    async function runSingleExamOnCoursePage(current, myKey, item) {
        const examKey = normTitle(item.examKey || item.examName || item.examId);
        const task = {
            title: current.title,
            key: myKey,
            url: current.url || location.href,
            courseTitle: current.title,
            courseKey: myKey,
            courseUrl: current.url || location.href,
            examName: item.examName || examKey,
            examKey,
            examId: item.examId || '',
            stage: 'opening',
            mode: 'in-course',
            startedAt: Date.now(),
        };
        ss('examTask', task);
        Panel.setStatus(`自动考试: ${item.examName || examKey}`);
        Panel.addLog(`→ 开始自动考试: ${item.examName || examKey}`);

        const resultPromise = waitForExamResultEvent(examKey, CONFIG.examTimeoutSec * 1000);
        const beforeOpen = getLastOpen();
        const stampBefore = beforeOpen ? (beforeOpen.ts || 0) : 0;
        setAutoConfirm(15000);
        try { item.el.click(); } catch (e) { warn('点击考试入口失败', e); }
        await wait(900);
        setAutoConfirm(0);
        const lastOpen = getLastOpen();
        if (lastOpen && (lastOpen.ts || 0) > stampBefore && !lastOpen.ok && lastOpen.url) {
            Panel.addLog('考试弹窗被浏览器拦截，使用 GM_openInTab 兜底打开');
            let targetUrl = lastOpen.url;
            try { targetUrl = new URL(targetUrl, location.href).href; } catch (e) {}
            try {
                if (typeof GM_openInTab === 'function') {
                    GM_openInTab(targetUrl, { active: true, insert: true, setParent: true });
                } else {
                    window.open(targetUrl, '_blank');
                }
            } catch (e) { warn('兜底打开考试页面失败', e); }
        }
        Panel.addLog('已点击“开始考试”，等待考试页自动答题并提交...');
        const res = await resultPromise;
        const ok = !!(res && res.ok);
        const score = res && res.score != null ? res.score : null;
        const curTask = gs('examTask', null);
        if (curTask && normTitle(curTask.examKey) === examKey) {
            curTask.stage = 'done';
            curTask.result = { ok, message: (res && res.message) || '', score };
            ss('examTask', curTask);
        }
        if (ok) {
            Panel.addLog(`✓ 考试完成${score != null ? '（' + score + ' 分）' : ''}: ${item.examName || examKey}`);
        } else {
            Panel.addLog(`⚠ 考试未成功(${(res && res.message) || '未知'}): ${item.examName || examKey}`);
        }
        return { ok, score, message: (res && res.message) || '' };
    }

    async function checkCourseExamAfterVideo(current, myKey) {
        const meta = { checked: false, attempts: [], failed: false };
        if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return meta;
        Panel.addLog('检查“课后考试”栏是否有考试项...');
        const tab = await openCourseExamTab();
        if (!tab) {
            Panel.addLog('⚠ 未找到“课后考试”标签，按无考试项继续');
            return meta;
        }
        meta.checked = true;
        await waitFor(() => {
            const items = collectCourseExamItems();
            if (items.some(it => it.visible)) return true;
            const panels = Array.from(document.querySelectorAll('.ncon .tab1'));
            return panels.some(p => isElementShown(p)) ? true : null;
        }, 2500, 200);

        const maxRounds = 5;
        for (let round = 0; round < maxRounds; round++) {
            if (gs('phase', Phase.IDLE) !== Phase.RUNNING) break;
            if (round > 0) {
                await openCourseExamTab();
                await wait(500);
            }
            const items = collectCourseExamItems().filter(it => it.visible);
            if (!items.length) {
                if (round === 0) Panel.addLog('“课后考试”栏内无考试项，继续正常流程');
                break;
            }
            const attempted = getExamAttemptedNames();
            const names = items.map(it => it.examName || it.examKey).join('、');
            Panel.addLog(`“课后考试”栏发现 ${items.length} 个考试项: ${names.slice(0, 100)}`);
            const next = items.find(it => {
                const key = normTitle(it.examKey || it.examName);
                return key && !attempted.includes(key);
            });
            if (!next) {
                Panel.addLog('考试项均已在本次运行中考试过（按考试名称匹配），跳过');
                break;
            }
            const examKey = normTitle(next.examKey || next.examName || next.examId);
            markExamAttemptedName(examKey);
            meta.attempts.push(next.examName || examKey);
            const examRes = await runSingleExamOnCoursePage(current, myKey, next);
            if (!examRes.ok) {
                meta.failed = true;
                break;
            }
            if (gs('phase', Phase.IDLE) !== Phase.RUNNING) break;
            await wait(800);
        }
        return meta;
    }

    async function findExamEntry() {
        const extract = (el) => {
            const oc = el.getAttribute('onclick') || '';
            const m = oc.match(/CreateExam\s*\(\s*['"]([^'"]+)['"]/i);
            if (m) {
                const tr = el.closest('tr');
                let examName = '';
                if (tr && tr.cells && tr.cells.length) {
                    examName = normTitle(tr.cells[0].innerText || tr.cells[0].textContent || '');
                }
                if (!examName) {
                    examName = normTitle((tr ? tr.innerText : '') || '').split(/\s+/)[0] || '';
                }
                return { el, examId: m[1], examName, examKey: normTitle(examName) };
            }
            const href = el.getAttribute('href') || '';
            if (/chkexam\.aspx/i.test(href)) {
                const m2 = href.match(/ExamID=([^&'"]+)/i);
                return { el, examId: m2 ? decodeURIComponent(m2[1]) : '', examName: '', examKey: '' };
            }
            return null;
        };
        const search = () => {
            const els = Array.from(document.querySelectorAll('a[onclick], input[onclick], span[onclick], button[onclick], [onclick*="CreateExam"], a[href]'));
            for (const el of els) {
                const r = extract(el);
                if (r) return r;
            }
            return null;
        };
        let found = await waitFor(() => search(), 6000, 250);
        if (found) return found;
        // 兜底：若考试入口在未激活的选项卡内，先切到“课后考试”再找
        log('未直接找到考试入口，切换到“课后考试”标签');
        await openCourseExamTab();
        found = await waitFor(() => search(), 6000, 250);
        return found;
    }

    async function handleCourseExamEntry(current, myKey) {
        Panel.setStatus(`需考试: ${current.title}`);
        Panel.addLog('正在查找“开始考试”入口...');
        await waitForDomComplete(CONFIG.pageWaitMs);
        const entry = await findExamEntry();
        if (!entry) {
            Panel.addLog('⚠ 未找到“开始考试”入口，通知列表页跳过该课程');
            emitEvent('examResult', {
                key: myKey,
                examKey: '',
                examName: '',
                courseKey: myKey,
                courseTitle: current.title,
                title: current.title,
                ok: false,
                message: '未找到考试入口',
                at: Date.now(),
            });
            await wait(350);
            await closeSelf();
            return;
        }
        const examKey = normTitle(entry.examKey || entry.examName || current.title);
        const attemptedNames = getExamAttemptedNames();
        if (examKey && attemptedNames.includes(examKey)) {
            Panel.addLog(`本轮已考过该考试（${entry.examName || examKey}），跳过`);
            emitEvent('examResult', {
                key: examKey,
                examKey,
                examName: entry.examName || '',
                courseKey: myKey,
                courseTitle: current.title,
                title: current.title,
                ok: false,
                message: '本轮已考过该考试，跳过',
                at: Date.now(),
            });
            await wait(350);
            await closeSelf();
            return;
        }
        markExamAttemptedName(examKey);
        const task = gs('examTask', null) || {};
        task.title = current.title;
        task.key = myKey;
        task.url = current.url || task.url || location.href;
        task.courseTitle = current.title;
        task.courseKey = myKey;
        task.courseUrl = current.url || location.href;
        task.examName = entry.examName || '';
        task.examKey = examKey;
        task.stage = 'opening';
        task.examId = entry.examId || task.examId || '';
        task.startedAt = task.startedAt || Date.now();
        task.mode = 'list-fallback';
        ss('examTask', task);
        log(`找到考试入口: CreateExam(${entry.examId}), 考试名称=${entry.examName || '(未识别)'}`);

        const beforeOpen = getLastOpen();
        const stampBefore = beforeOpen ? (beforeOpen.ts || 0) : 0;
        setAutoConfirm(15000);
        Panel.addLog('点击“开始考试”，打开考试页面...');
        try { entry.el.click(); } catch (e) { warn('点击考试入口失败', e); }

        await wait(900);
        setAutoConfirm(0);
        const lastOpen = getLastOpen();
        if (lastOpen && (lastOpen.ts || 0) > stampBefore && !lastOpen.ok && lastOpen.url) {
            Panel.addLog('考试弹窗被浏览器拦截，使用 GM_openInTab 兜底打开');
            let targetUrl = lastOpen.url;
            try { targetUrl = new URL(targetUrl, location.href).href; } catch (e) {}
            try {
                if (typeof GM_openInTab === 'function') {
                    GM_openInTab(targetUrl, { active: true, insert: true, setParent: true });
                } else {
                    window.open(targetUrl, '_blank');
                }
            } catch (e) { warn('兜底打开考试页面失败', e); }
        }
        Panel.addLog('已进入考试流程，等待考试页自动答题并提交...');
        Panel.setStatus('考试流程进行中...');
        // 课程页保持打开，由列表页在收到考试结果后关闭
    }

    async function handleChkExamPage() {
        if (gs('phase', Phase.IDLE) !== Phase.RUNNING) {
            log('非运行状态，保留 chkExam 页面默认行为');
            return;
        }
        log('chkExam 辅助页：处理考试窗口跳转');
        await waitForDomComplete(6000);
        const deadline = Date.now() + 5000;
        let lastOpen = null;
        while (Date.now() < deadline) {
            lastOpen = getLastOpen();
            if (lastOpen && lastOpen.url) break;
            await wait(200);
        }
        if (lastOpen && lastOpen.url) {
            if (!lastOpen.ok) {
                Panel.addLog('chkExam 弹窗被拦截，使用 GM_openInTab 兜底打开考试页');
                let targetUrl = lastOpen.url;
                try { targetUrl = new URL(targetUrl, location.href).href; } catch (e) {}
                try {
                    if (typeof GM_openInTab === 'function') {
                        GM_openInTab(targetUrl, { active: true, insert: true, setParent: true });
                    } else {
                        window.open(targetUrl, '_blank');
                    }
                } catch (e) { warn('兜底打开考试页失败', e); }
            } else {
                Panel.addLog('chkExam 已自动打开考试页面');
            }
        } else {
            log('chkExam 未捕获到 window.open，可能页面脚本结构变化');
        }
        await wait(1800);
        await closeSelf();
    }

    async function handleExamCreatePage() {
        if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;
        log('ExamCreate 辅助页：等待页面跳转到 ExamMain');
    }

    async function handleCourseDetail() {
        if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;

        const current = gs('currentCourse', null);
        if (!current || !current.title) {
            log('无当前课程信息，忽略课程详情页');
            return;
        }
        const myKey = normTitle(current.title);

        // 自动考试流程：课程页只点击“开始考试”入口，不执行正常学习/评价
        const examTask = gs('examTask', null);
        if (examTask && normTitle(examTask.key || examTask.title) === myKey) {
            if (!sameCourseUrl(current.url, location.href)) {
                log('不是当前考试任务的课程页，忽略', { expected: current.url, actual: location.href });
                return;
            }
            if (examTask.stage === 'entry') {
                await handleCourseExamEntry(current, myKey);
                return;
            }
            if (['opening', 'exam', 'submitted'].includes(examTask.stage)) {
                Panel.setStatus(`考试流程进行中: ${current.title}`);
                log(`考试流程已启动(stage=${examTask.stage})，忽略课程页重复进入`);
                return;
            }
        }

        // 检测是否是评价提交后页面刷新/跳转回来（先于 URL 校验，防止 postback 改写 URL 参数）
        const stage = readCourseStage();
        if (stage && normTitle(stage.key) === myKey) {
            const stageExamMeta = {
                examChecked: !!stage.examChecked,
                examAttempts: Array.isArray(stage.examAttempts) ? stage.examAttempts : [],
                examFail: !!stage.examFail,
            };
            if (stage.stage === 'submitting' && Date.now() - stage.ts < 120000) {
                Panel.setStatus(`课程: ${current.title}`);
                Panel.addLog('检测到评价提交后的页面刷新，等待完成...');
                await waitForDomComplete(6000);
                await wait(1500);
                await finishCoursePage(Object.assign({ ok: true, reason: 'submitted' }, stageExamMeta));
                return;
            }
            if (stage.stage === 'done') {
                Panel.setStatus(`课程: ${current.title}`);
                await finishCoursePage(Object.assign({ ok: true, reason: 'already-done' }, stageExamMeta));
                return;
            }
            if (stage.stage === 'waiting-video') {
                Panel.setStatus(`课程: ${current.title}`);
                Panel.addLog('等待视频期间页面刷新，标记失败并关闭');
                await finishCoursePage({ ok: false, reason: 'course-page-reloaded' });
                return;
            }
        }

        if (!sameCourseUrl(current.url, location.href)) {
            log('不是当前处理的课程，跳过', { expected: current.url, actual: location.href });
            return;
        }

        Panel.setStatus(`课程: ${current.title}`);
        Panel.addLog('在课程详情页');
        await waitForDomComplete(CONFIG.pageWaitMs);

        let videoUnlisten = null;
        let videoTimer = null;
        const cleanup = () => {
            if (videoUnlisten) { videoUnlisten(); videoUnlisten = null; }
            if (videoTimer) { clearTimeout(videoTimer); videoTimer = null; }
        };

        const onVideoResult = async (payload) => {
            const incomingKey = normTitle(payload && (payload.key || payload.title));
            if (incomingKey !== myKey) {
                log('忽略其他课程的视频信号', payload);
                return;
            }
            cleanup();
            if (!payload.ok) {
                Panel.addLog(`⚠ 视频未完成: ${payload.reason || '未知原因'}`);
                await finishCoursePage({ ok: false, reason: payload.reason || 'video-failed' });
                return;
            }
            Panel.addLog('✓ 视频完成，检查“课后考试”栏...');
            let examMeta = { checked: false, attempts: [], failed: false };
            try {
                examMeta = await checkCourseExamAfterVideo(current, myKey);
            } catch (e) {
                warn('检查课后考试异常', e);
                Panel.addLog('⚠ 检查“课后考试”栏异常: ' + ((e && e.message) || e));
            }
            if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;
            Panel.addLog('开始评价');
            await wait(600);
            await doRating(current, myKey, examMeta);
        };

        videoUnlisten = listenEvent('videoResult', onVideoResult);
        videoTimer = setTimeout(async () => {
            cleanup();
            if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;
            const curNow = gs('currentCourse', null);
            if (!curNow || normTitle(curNow.title) !== myKey) return;
            Panel.addLog(`⚠ 等待视频完成超时(${CONFIG.videoTimeoutSec}s)`);
            await finishCoursePage({ ok: false, reason: 'video-timeout' });
        }, CONFIG.videoTimeoutSec * 1000);

        writeCourseStage('waiting-video', myKey);
        const learnBtn = await findLearnButton();
        if (!learnBtn) {
            cleanup();
            Panel.addLog('⚠ 未找到学习按钮，关闭课程页');
            await finishCoursePage({ ok: false, reason: 'learn-button-not-found' });
            return;
        }

        Panel.addLog('点击学习按钮，打开视频...');
        const lastOpenBefore = getLastOpen();
        const stampBefore = lastOpenBefore ? (lastOpenBefore.ts || 0) : 0;
        try { learnBtn.click(); } catch (e) { warn('点击学习按钮失败', e); }

        // 若页面调用的 window.open 被浏览器拦截，用 GM_openInTab 兜底
        await wait(700);
        const lastOpen = getLastOpen();
        if (lastOpen && (lastOpen.ts || 0) > stampBefore && !lastOpen.ok && lastOpen.url) {
            Panel.addLog('页面弹窗被拦截，使用 GM_openInTab 打开视频页');
            let videoUrl = lastOpen.url;
            try { videoUrl = new URL(videoUrl, location.href).href; } catch (e) {}
            try {
                if (typeof GM_openInTab === 'function') {
                    GM_openInTab(videoUrl, { active: true, insert: true, setParent: true });
                } else {
                    window.open(videoUrl, '_blank');
                }
            } catch (e) { warn('兜底打开视频页失败', e); }
        }
    }

    async function doRating(current, myKey, examMeta) {
        const meta = examMeta || { checked: false, attempts: [], failed: false };
        const metaFields = {
            examChecked: !!meta.checked,
            examAttempts: Array.isArray(meta.attempts) ? meta.attempts : [],
            examFail: !!meta.failed,
        };
        const withMeta = (r) => Object.assign({}, r, metaFields);
        Panel.addLog('开始提交评价...');

        let txtArea = null, subBtn = null, starContainer = null;
        const ready = await waitFor(() => {
            txtArea = document.getElementById('txtArea');
            subBtn = document.getElementById('SubComment');
            starContainer = document.getElementById('star_submit');
            return subBtn && starContainer ? { txtArea, subBtn, starContainer } : null;
        }, 8000, 400);

        log(`表单元素: txtArea=${!!txtArea}, star_submit=${!!starContainer}, subBtn=${!!subBtn}`);

        if (!ready) {
            Panel.addLog('⚠ 未找到评价表单，可能已评价过或页面结构变化');
            await finishCoursePage(withMeta({ ok: true, reason: 'no-rating-form' }));
            return;
        }

        try {
            const origTxt = txtArea ? txtArea.value : '';
            const scoreInput = starContainer.querySelector('input[name="score"]');
            const hidSpell = document.getElementById('HidSpell');
            const origScore = scoreInput ? scoreInput.value : '';
            const origHidSpell = hidSpell ? hidSpell.value : '';

            // 直接写隐藏域：jquery.raty 的点击回调依赖鼠标坐标，合成点击会把 #HidSpell 写成 NaN
            if (scoreInput) scoreInput.value = String(CONFIG.rating);
            if (hidSpell) hidSpell.value = String(CONFIG.rating);
            if (txtArea) {
                txtArea.value = CONFIG.comment;
                try {
                    txtArea.dispatchEvent(new Event('input', { bubbles: true }));
                    txtArea.dispatchEvent(new Event('change', { bubbles: true }));
                } catch (e) {}
            }

            setAutoConfirm(8000);
            writeCourseStage('submitting', myKey, metaFields);
            Panel.addLog(`提交评价(评分${CONFIG.rating}星)...`);

            const submitAt = Date.now();
            try { subBtn.click(); } catch (e) { warn('点击提交评价失败', e); }

            // 等待页面提示或开始跳转（最多约 2.5s，再留一点缓冲）
            await waitFor(() => {
                if (pageUnloading) return true;
                const a = getLastAlert();
                return a && a.ts >= submitAt && a.msg ? true : false;
            }, 2500, 150);
            await wait(600);
            setAutoConfirm(0);

            if (pageUnloading) {
                Panel.addLog('页面正在提交刷新，等待新页面接管...');
                return;
            }

            // 恢复原值，清除浏览器 dirty 状态（提交动作已完成）
            try {
                if (txtArea) txtArea.value = origTxt;
                if (scoreInput) scoreInput.value = origScore;
                if (hidSpell) hidSpell.value = origHidSpell;
            } catch (e) {}

            let ok = true;
            let reason = 'rated';
            const alertInfo = getLastAlert();
            if (alertInfo && alertInfo.ts >= submitAt && alertInfo.msg) {
                const msg = alertInfo.msg || '';
                if (alertInfo.kind === 'alert' && /失败|错误|不能|请先|请输入|无效|异常/.test(msg)) {
                    ok = false;
                    reason = '评价提示: ' + msg.slice(0, 60);
                } else {
                    Panel.addLog(`提示: ${msg.slice(0, 100)}`);
                }
            }
            if (ok) Panel.addLog('✓ 评价已提交');
            await finishCoursePage(withMeta({ ok, reason }));
        } catch (e) {
            warn('评价出错:', e);
            setAutoConfirm(0);
            await finishCoursePage(withMeta({ ok: false, reason: 'rating-error' }));
        }
    }

    // ╔══════════════════════════════════════════╗
    // ║        视 频 播 放 页 处 理               ║
    // ╚══════════════════════════════════════════╝
    const VIDEO_STAGE_KEY = 'cch_video_stage';

    async function emitVideoResult(key, result) {
        const cur = gs('currentCourse', null);
        emitEvent('videoResult', {
            key,
            title: (cur && cur.title) || '',
            ok: !!(result && result.ok),
            reason: (result && result.reason) || '',
            at: Date.now(),
        });
        Panel.addLog(result && result.ok
            ? '视频心跳已上报，关闭视频页'
            : `视频处理失败：${(result && result.reason) || '未知'}，关闭视频页`);
        await wait(500);
        await closeSelf();
    }

    async function handleVideoPage() {
        if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;

        const current = gs('currentCourse', null);
        const myKey = normTitle(current && current.title);
        if (!myKey) {
            log('视频页无当前课程信息，忽略');
            return;
        }

        // 注入后网站自动刷新：同一标签页 sessionStorage 保留，直接视为完成
        const stage = readSession(VIDEO_STAGE_KEY);
        if (stage && stage.key === myKey && stage.stage === 'injected' && Date.now() - stage.ts < 600000) {
            log('页面已刷新（注入后网站自动刷新），直接关闭');
            Panel.addLog('视频页已刷新，通知课程页并关闭');
            removeSession(VIDEO_STAGE_KEY);
            await emitVideoResult(myKey, { ok: true, reason: 'refreshed' });
            return;
        }
        removeSession(VIDEO_STAGE_KEY);

        await waitForDomComplete(8000);
        const hasSubTime = await waitFor(
            () => typeof unsafeWindow.SubTime === 'function',
            8000,
            200
        );
        log(`SubTime: ${!!hasSubTime}, m_time: ${unsafeWindow.m_time}`);

        if (!hasSubTime) {
            Panel.addLog('⚠ SubTime 不存在，无法注入心跳');
            await emitVideoResult(myKey, { ok: false, reason: 'SubTime-missing' });
            return;
        }

        try {
            Panel.setStatus('视频: 注入心跳中...');
            Panel.addLog(`注入 m_time=999999, 心跳 ${CONFIG.heartbeatInterval}ms`);
            unsafeWindow.m_time = 999999;
            try { unsafeWindow.SubTime(); } catch (e) { warn('首次调用 SubTime 失败', e); }
            unsafeWindow.setInterval(unsafeWindow.SubTime, CONFIG.heartbeatInterval);
            writeSession(VIDEO_STAGE_KEY, { key: myKey, stage: 'injected', ts: Date.now() });

            Panel.addLog(`等待 ${CONFIG.waitAfterInject}s（心跳上报中）...`);
            for (let s = CONFIG.waitAfterInject; s > 0; s--) {
                if (gs('phase', Phase.IDLE) !== Phase.RUNNING) {
                    Panel.addLog('已停止，关闭视频页');
                    removeSession(VIDEO_STAGE_KEY);
                    await closeSelf();
                    return;
                }
                Panel.setProgress(`心跳上报 ${s}s`);
                await wait(1000);
            }
            await emitVideoResult(myKey, { ok: true, reason: 'heartbeat-sent' });
        } catch (e) {
            warn('心跳注入失败', e);
            setPageActive(false);
            await emitVideoResult(myKey, { ok: false, reason: 'inject-error' });
        }
    }

    // ╔══════════════════════════════════════════╗
    // ║   入 口 导 航（从登录后首页进入专题列表）  ║
    // ╚══════════════════════════════════════════╝
    async function handleEntryNavigation() {
        if (gs('phase', Phase.IDLE) !== Phase.RUNNING) return;
        Panel.setStatus('正在前往专题学习...');
        await waitForDomComplete(CONFIG.pageWaitMs);

        const anchors = Array.from(document.querySelectorAll('a[href]'));
        const findLink = (re) => anchors.find(a => {
            const href = a.getAttribute('href') || '';
            return re.test(href) && !/^javascript:/i.test(href);
        });

        // 1) 直接找专题列表入口（顶部"专题学习"或左侧"我的专题"）
        const dutyLink = findLink(/mydutylist\.aspx/i);
        if (dutyLink) {
            Panel.addLog(`→ 点击入口: ${normTitle(dutyLink.textContent) || '专题学习'}`);
            location.href = dutyLink.href;
            return;
        }
        // 2) 门户首页的"进入学习平台"
        const homeLink = findLink(/home\/homepage\.aspx/i);
        if (homeLink) {
            Panel.addLog(`→ 点击入口: ${normTitle(homeLink.textContent) || '进入学习平台'}`);
            location.href = homeLink.href;
            return;
        }
        // 3) 先点横向"我的课堂"，等新页面出现纵向"我的专题"
        const classLink = findLink(/myclass\/index\.aspx/i);
        if (classLink) {
            Panel.addLog(`→ 点击入口: ${normTitle(classLink.textContent) || '我的课堂'}`);
            location.href = classLink.href;
            return;
        }

        Panel.addLog('⚠ 未找到专题学习入口，请确认已登录');
        stopRun('未找到专题学习入口，已停止');
    }

    // ╔══════════════════════════════════════════╗
    // ║        考 试 页 自 动 答 题 / 交 卷         ║
    // ╚══════════════════════════════════════════╝
    const ExamSolver = {
        topPageWin() {
            try { return unsafeWindow; } catch (e) { return window; }
        },

        safeHref(win) {
            try { return String(win.location.href || ''); } catch (e) { return ''; }
        },

        getFrameWindow(name) {
            try {
                const w = this.topPageWin();
                const el = w.document.getElementsByName(name)[0];
                if (el && el.contentWindow) return el.contentWindow;
            } catch (e) {}
            try {
                const w = this.topPageWin();
                if (w.frames && w.frames[name]) return w.frames[name];
            } catch (e) {}
            return null;
        },

        getFrames() {
            let headerWin = this.getFrameWindow('topFrame');
            let mainWin = this.getFrameWindow('mainFrame');
            let postWin = this.getFrameWindow('postFrame');
            try {
                const w = this.topPageWin();
                for (let i = 0; i < w.frames.length; i++) {
                    const fw = w.frames[i];
                    let href = '';
                    try { href = String(fw.location.href || '').toLowerCase(); } catch (e) { continue; }
                    if (!headerWin && href.includes('examheader.aspx')) headerWin = fw;
                    if (!mainWin && href.includes('examdo.aspx')) mainWin = fw;
                    if (!postWin && href.includes('examsave.aspx')) postWin = fw;
                }
            } catch (e) {}
            return { headerWin, mainWin, postWin };
        },

        findSubmitAnchor(doc) {
            try {
                const anchors = Array.from(doc.querySelectorAll('a[onclick]'));
                return anchors.find(a => {
                    const oc = a.getAttribute('onclick') || '';
                    return /(^|[^\w])SubmitExam\s*\(/i.test(oc) && !/ResearchSubmitExam/i.test(oc);
                }) || null;
            } catch (e) { return null; }
        },

        typeName(tmtx) {
            const map = { '1': '单选', '2': '多选', '3': '判断' };
            return map[String(tmtx)] || ('题型' + tmtx);
        },

        normalizeStd(tmtx, std) {
            const s = String(std || '').trim().toLowerCase();
            if (String(tmtx) === '2') return s.replace(/[^a-z0-9]/g, '').split('').sort().join('');
            return s;
        },

        collectChoiceValue(inputs, tmtx) {
            const vals = inputs
                .filter(el => el.checked)
                .map(el => String(el.value || '').trim().toLowerCase());
            if (String(tmtx) === '2') return vals.sort().join('');
            return vals.join('');
        },

        async waitExamReady(timeout = 15000) {
            const start = Date.now();
            while (Date.now() - start < timeout) {
                const f = this.getFrames();
                try {
                    if (f.headerWin && f.mainWin) {
                        const hd = f.headerWin.document;
                        const md = f.mainWin.document;
                        if (hd && md && hd.readyState !== 'loading' && md.readyState !== 'loading') {
                            const hasQuestion = !!(md.getElementById('tmtx_1') || md.querySelector('input[name^="tmjo_"]'));
                            const hasSubmit = !!this.findSubmitAnchor(hd);
                            if (hasQuestion && hasSubmit) return f;
                        }
                    }
                } catch (e) {}
                await wait(250);
            }
            return null;
        },

        ensureFrameHelper(win) {
            try {
                const doc = win.document;
                const root = doc.documentElement;
                if (root && root.getAttribute('data-cch-exam-helper') === '1') return true;
                const s = doc.createElement('script');
                s.textContent = `(function () {
                    if (window.__cchExamHelperInstalled) return;
                    window.__cchExamHelperInstalled = true;
                    window.__cchExamConfirmLog = window.__cchExamConfirmLog || [];
                    window.__cchExamAlertLog = window.__cchExamAlertLog || [];
                    window.confirm = function (msg) {
                        try {
                            window.__cchExamConfirmLog.push({ t: Date.now(), msg: String(msg == null ? '' : msg) });
                            document.documentElement.setAttribute('data-cch-exam-confirm-log', JSON.stringify(window.__cchExamConfirmLog));
                        } catch (e) {}
                        return true;
                    };
                    window.alert = function (msg) {
                        try {
                            window.__cchExamAlertLog.push({ t: Date.now(), msg: String(msg == null ? '' : msg) });
                            document.documentElement.setAttribute('data-cch-exam-alert-log', JSON.stringify(window.__cchExamAlertLog));
                        } catch (e) {}
                    };
                    document.documentElement.setAttribute('data-cch-exam-helper', '1');
                })();`;
                (root || doc.head || doc.body).appendChild(s);
                s.remove();
                return !!(root && root.getAttribute('data-cch-exam-helper') === '1');
            } catch (e) {
                warn('考试页辅助脚本注入失败', e);
                return false;
            }
        },

        getExamLog(win, attr) {
            try {
                const raw = win.document.documentElement.getAttribute(attr);
                const arr = raw ? JSON.parse(raw) : [];
                return Array.isArray(arr) ? arr : [];
            } catch (e) { return []; }
        },

        getHeaderWarning(doc) {
            try {
                const el = doc.getElementById('lblWarning');
                return el ? String(el.textContent || el.innerText || '').trim() : '';
            } catch (e) { return ''; }
        },

        fillAnswers(mainWin) {
            const doc = mainWin.document;
            let ids = Array.from(doc.querySelectorAll('input[name="serial"]'))
                .map(i => parseInt(i.value, 10))
                .filter(n => !isNaN(n));
            if (!ids.length) {
                ids = [];
                for (let n = 1; n <= 500; n++) {
                    if (doc.getElementById('tmtx_' + n)) ids.push(n);
                    else if (n > 20) break;
                }
            }
            if (!ids.length) return { ok: false, answered: 0, total: 0, missing: ['未找到题目'], details: [] };

            const details = [];
            const missing = [];
            let answered = 0;

            for (const n of ids) {
                try {
                    const txtEl = doc.getElementById('tmtx_' + n);
                    const tmtx = txtEl ? String(txtEl.value || '').trim() : '';
                    const joEl = doc.getElementById('tmjo_' + n);
                    const rawStd = joEl ? String(joEl.value || '').trim() : '';
                    const std = rawStd.toLowerCase();
                    const normStd = this.normalizeStd(tmtx, std);
                    const inputs = Array.from(doc.getElementsByName('tmda_' + n));
                    const label = this.typeName(tmtx);

                    if (!inputs.length) {
                        missing.push(`第${n}题（无输入控件）`);
                        details.push(`第${n}题 ${label}: 未找到输入控件`);
                        continue;
                    }

                    const isChoice = inputs.some(el => /^(radio|checkbox)$/i.test(el.type || ''));
                    let actual = '';

                    if (isChoice) {
                        if (!std) {
                            missing.push(`第${n}题（标准答案为空）`);
                            details.push(`第${n}题 ${label}: 标准答案为空`);
                            continue;
                        }
                        const desired = String(tmtx) === '2'
                            ? normStd.split('')
                            : [std];
                        const desiredSet = new Set(desired);

                        for (const el of inputs) {
                            const val = String(el.value || '').trim().toLowerCase();
                            const want = desiredSet.has(val);
                            if (!!el.checked !== want) {
                                try { el.click(); } catch (e) {}
                            }
                        }
                        // 兜底：若 click 后状态仍不符，直接设置 checked 并派发事件
                        for (const el of inputs) {
                            const val = String(el.value || '').trim().toLowerCase();
                            const want = desiredSet.has(val);
                            if (!!el.checked !== want) {
                                try {
                                    el.checked = want;
                                    el.dispatchEvent(new mainWin.Event('change', { bubbles: true }));
                                } catch (e) {}
                            }
                        }

                        actual = this.collectChoiceValue(inputs, tmtx);
                        try { if (typeof mainWin.check_index === 'function') mainWin.check_index(n); } catch (e) {}

                        if (actual.toLowerCase() !== normStd) {
                            missing.push(`第${n}题（期望 ${std}，实际 ${actual || '未选'}）`);
                            details.push(`第${n}题 ${label}: 填写失败 期望=${std} 实际=${actual || '未选'}`);
                            continue;
                        }
                    } else {
                        if (!std) {
                            missing.push(`第${n}题（主观题/标准答案为空）`);
                            details.push(`第${n}题 ${label}: 标准答案为空，无法自动作答`);
                            continue;
                        }
                        for (const el of inputs) {
                            if (el.type === 'hidden') continue;
                            try {
                                el.value = rawStd;
                                el.dispatchEvent(new mainWin.Event('input', { bubbles: true }));
                                el.dispatchEvent(new mainWin.Event('change', { bubbles: true }));
                            } catch (e) {}
                        }
                        try { if (typeof mainWin.check_index === 'function') mainWin.check_index(n); } catch (e) {}
                        actual = inputs.map(el => el.value).join(',');
                    }

                    const done = (typeof mainWin.check_tx === 'function') ? !!mainWin.check_tx(n) : true;
                    if (done) {
                        answered++;
                        details.push(`第${n}题 ${label}: ${std}（已选 ${actual}）`);
                    } else {
                        missing.push(`第${n}题（check_tx 未通过）`);
                        details.push(`第${n}题 ${label}: 未通过检查 实际=${actual || '空'}`);
                    }
                } catch (e) {
                    missing.push(`第${n}题（异常 ${(e && e.message) || e}）`);
                }
            }

            return { ok: missing.length === 0 && answered > 0, answered, total: ids.length, missing, details };
        },

        async submitAndWatch(frames) {
            const { headerWin, mainWin } = frames;
            const headerDoc = headerWin.document;
            const mainDoc = mainWin.document;
            const submitAnchor = this.findSubmitAnchor(headerDoc);
            if (!submitAnchor) return { ok: false, reason: '未找到“提交答卷”按钮' };

            const forb = headerDoc.getElementById('ForbitOperate');
            if (forb && String(forb.value) === '1') {
                return { ok: false, reason: '页面显示正在交卷（ForbitOperate=1），未重复提交' };
            }

            const helperOk = this.ensureFrameHelper(mainWin);
            if (!helperOk) {
                return { ok: false, reason: '无法注入提交确认拦截，已取消提交' };
            }
            Panel.addLog('已注入提交确认拦截，将自动确认“确认提交答卷吗？”');

            const beforeHref = this.safeHref(this.topPageWin());
            const beforeWarn = this.getHeaderWarning(headerDoc);
            const confirmCount0 = this.getExamLog(mainWin, 'data-cch-exam-confirm-log').length;
            const alertCount0 = this.getExamLog(mainWin, 'data-cch-exam-alert-log').length;

            Panel.addLog('点击页面“提交答卷”按钮（SubmitExam）');
            try {
                submitAnchor.click();
            } catch (e) {
                return { ok: false, reason: '点击提交答卷按钮失败: ' + ((e && e.message) || e) };
            }
            await wait(400);

            const saveModeEl = mainDoc.getElementById('SaveMode');
            if (saveModeEl && String(saveModeEl.value) !== '1') {
                Panel.addLog(`⚠ 点击后 SaveMode=${saveModeEl.value}（预期 1），可能未进入交卷流程`);
            } else {
                Panel.addLog('已进入交卷流程，等待服务器返回结果...');
            }
            Panel.setStatus('已点击提交答卷，等待系统处理...');

            this.watchAfterSubmit({
                headerWin, mainWin, frames, beforeHref, beforeWarn,
                confirmCount0, alertCount0, startedAt: Date.now(),
            }).catch(e => warn('交卷结果监控异常', e));

            return { ok: true, reason: 'clicked' };
        },

        async watchAfterSubmit(ctx) {
            const { headerWin, mainWin, beforeHref, confirmCount0, alertCount0 } = ctx;
            const start = Date.now();
            let lastWarn = ctx.beforeWarn;
            let lastConfirm = confirmCount0;
            let lastAlert = alertCount0;
            let lastPostSig = '';
            let stableLogged = false;

            while (Date.now() - start < 180000) {
                await wait(500);

                // 顶层页面跳转/刷新（交卷后通常跳转成绩页）
                const nowHref = this.safeHref(this.topPageWin());
                if (nowHref && beforeHref && nowHref !== beforeHref) {
                    Panel.addLog('页面已跳转: ' + nowHref);
                    Panel.setStatus('交卷完成，页面已跳转到结果页');
                    return;
                }

                // 自动确认/提示记录
                const cLog = this.getExamLog(mainWin, 'data-cch-exam-confirm-log');
                while (cLog.length > lastConfirm) {
                    const item = cLog[lastConfirm++];
                    Panel.addLog(`自动确认弹窗: ${item.msg}`);
                }
                const aLog = this.getExamLog(mainWin, 'data-cch-exam-alert-log');
                while (aLog.length > lastAlert) {
                    const item = aLog[lastAlert++];
                    Panel.addLog(`页面提示: ${item.msg}`);
                }

                // 顶部状态栏文字
                try {
                    const warnTxt = this.getHeaderWarning(headerWin.document);
                    if (warnTxt && warnTxt !== lastWarn) {
                        lastWarn = warnTxt;
                        Panel.addLog('状态: ' + warnTxt);
                    }
                } catch (e) {}

                // 隐藏 postFrame 的服务器响应
                try {
                    const f = this.getFrames();
                    const postWin = f.postWin;
                    if (postWin && postWin !== this.topPageWin()) {
                        let postHref = '';
                        let bodyText = '';
                        let bodyHtml = '';
                        try { postHref = String(postWin.location.href || ''); } catch (e) {}
                        try {
                            bodyText = String((postWin.document.body && postWin.document.body.innerText) || '').replace(/\s+/g, ' ').trim();
                            bodyHtml = String((postWin.document.body && postWin.document.body.innerHTML) || '').replace(/\s+/g, ' ').trim();
                        } catch (e) {}
                        const sig = postHref + '|' + bodyText.slice(0, 200) + '|' + bodyHtml.slice(0, 200);
                        if (postHref && postHref !== 'about:blank' && sig !== lastPostSig) {
                            lastPostSig = sig;
                            Panel.addLog('服务器响应: ' + postHref + (bodyText ? ' | ' + bodyText.slice(0, 150) : ''));
                        }
                    }
                } catch (e) {}

                if (!stableLogged && Date.now() - start > 15000) {
                    stableLogged = true;
                    Panel.addLog('交卷处理中，继续等待结果...');
                }
            }
            Panel.addLog('⚠ 等待交卷结果超时（3 分钟），请查看页面当前状态');
        },

        async run(opts) {
            const autoSubmit = !opts || opts.submit !== false;
            Panel.setStatus(autoSubmit ? '考试页：自动答题并提交...' : '考试页：正在填入正确答案...');
            Panel.addLog(autoSubmit ? '开始自动答题并提交流程' : '开始一键填入正确答案（不自动提交）');
            const frames = await this.waitExamReady(15000);
            if (!frames) {
                Panel.setStatus('未找到考试页面元素');
                Panel.addLog('⚠ 未找到 ExamHeader/ExamDo 或“提交答卷”按钮，已停止');
                return { filled: false, submitted: false };
            }

            Panel.setStatus('正在按标准答案答题...');
            Panel.addLog('试卷已加载，读取 tmjo_N 标准答案并填涂...');
            const res = this.fillAnswers(frames.mainWin);
            Panel.addLog(`共 ${res.total} 题，已答 ${res.answered} 题`);
            for (const line of res.details.slice(0, 50)) Panel.addLog('  ' + line);

            if (!res.ok) {
                Panel.addLog('⚠ 存在未完成题目' + (autoSubmit ? '，已取消提交：' : '：') + res.missing.join('；'));
                Panel.setStatus(autoSubmit ? '自动答题有未完成题目，未提交' : '部分题目未能填入，请手动检查');
                return { filled: false, submitted: false };
            }

            // 用页面自带函数二次校验
            try {
                if (typeof frames.mainWin.check_finish === 'function') {
                    const ok = !!frames.mainWin.check_finish();
                    Panel.addLog(ok ? '✓ 页面检查：全部题目已完成' : '⚠ 页面检查：仍有题目未完成');
                    if (!ok) {
                        Panel.setStatus(autoSubmit ? '页面检查未通过，已取消提交' : '页面检查未完全通过，请手动检查');
                        return { filled: false, submitted: false };
                    }
                }
            } catch (e) {}

            if (!autoSubmit) {
                Panel.addLog('✓ 已按标准答案填入全部题目（未自动提交）');
                Panel.setStatus('已填入正确答案，请核对后点击页面“提交答卷”');
                return { filled: true, submitted: false };
            }

            if (gs('phase', Phase.IDLE) !== Phase.RUNNING) {
                Panel.addLog('运行已停止，取消自动提交');
                Panel.setStatus('已停止，未提交');
                return { filled: true, submitted: false };
            }

            Panel.setStatus('答题完成，准备提交答卷...');
            await wait(500);
            const submitRes = await this.submitAndWatch(frames);
            if (!submitRes.ok) {
                Panel.addLog('⚠ 提交失败: ' + submitRes.reason);
                Panel.setStatus('提交答卷失败');
                return { filled: true, submitted: false };
            }
            return { filled: true, submitted: true };
        },
    };

    // ╔══════════════════════════════════════════╗
    // ║              主 路 由                      ║
    // ╚══════════════════════════════════════════╝
    const Router = {
        async init() {
            await waitForBody(10000);
            if (isExamMain) await waitForPanelHost(15000);
            if (!isExamHelper) Panel.create();
            const phase = gs('phase', Phase.IDLE);
            log(`===== Course Learning Helper v${VERSION} 初始化 | phase=${phase} | URL=${location.href} =====`);
            log(`页面类型: subjectList=${isSubjectList} subjectDetail=${isSubjectDetail} courseDetail=${isCourseDetail} videoPage=${isVideoPage} examMain=${isExamMain} examMessage=${isExamMessage} chkExam=${isChkExam} examCreate=${isExamCreate}`);

            setPageActive(phase === Phase.RUNNING);

            // 跨标签页监听 phase 变化：同步弹窗拦截开关与按钮状态
            try {
                GM_addValueChangeListener(SK + 'phase', (k, oldV, newV) => {
                    const running = newV === Phase.RUNNING;
                    setPageActive(running);
                    if (running) {
                        Panel.showStop();
                    } else {
                        Panel.showStart();
                        clearWatchdog();
                        cleanupExamFlow();
                    }
                });
            } catch (e) {}

            Panel.loadRecentLogs();

            if (isChkExam) {
                await handleChkExamPage();
                return;
            }
            if (isExamCreate) {
                await handleExamCreatePage();
                return;
            }

            if (isExamMessage) {
                let msg = '';
                try { msg = new URLSearchParams(location.search).get('Message') || ''; } catch (e) {}
                if (msg) {
                    Panel.addLog('考试结果: ' + msg);
                    Panel.setStatus('考试结果：' + msg);
                } else {
                    Panel.setStatus('考试结果页');
                }
                // 自动考试流程：通知列表页考试已结束
                const examTask = gs('examTask', null);
                if (phase === Phase.RUNNING && examTask) {
                    const scoreMatch = msg.match(/(\d+(?:\.\d+)?)\s*分/);
                    const ok = !!msg
                        && !/失败|错误|异常|超时|未通过|不能|无法/.test(msg)
                        && /成功|成绩|分/.test(msg);
                    const examKey = normTitle(examTask.examKey || examTask.examName || '');
                    const courseKey = normTitle(examTask.courseKey || examTask.key || examTask.title || '');
                    const courseTitle = examTask.courseTitle || examTask.title || '';
                    emitEvent('examResult', {
                        key: examKey || courseKey,
                        examKey,
                        examName: examTask.examName || '',
                        courseKey,
                        courseTitle,
                        title: courseTitle,
                        ok,
                        score: scoreMatch ? Number(scoreMatch[1]) : null,
                        message: msg,
                        at: Date.now(),
                    });
                    examTask.stage = 'done';
                    examTask.result = { ok, message: msg };
                    ss('examTask', examTask);
                }
                // 结果页自带“关闭”按钮（onclick="myClose()"），自动点击后关闭当前窗口
                setTimeout(() => {
                    try {
                        const closeBtn = document.getElementById('btncancel')
                            || document.querySelector('[onclick*="myClose"]');
                        Panel.addLog('自动点击“关闭”按钮');
                        if (closeBtn) closeBtn.click();
                        else if (typeof unsafeWindow.myClose === 'function') unsafeWindow.myClose();
                        else window.close();
                        setTimeout(() => {
                            try {
                                const op = window.opener;
                                if (op && !op.closed) {
                                    let ohref = '';
                                    try { ohref = String(op.location.href || ''); } catch (e) {}
                                    if (/chkexam\.aspx/i.test(ohref)) op.close();
                                }
                            } catch (e) {}
                            try {
                                if (typeof unsafeWindow.myClose === 'function') unsafeWindow.myClose();
                                window.close();
                            } catch (e) {}
                        }, 1200);
                    } catch (e) { warn('自动关闭结果页失败', e); }
                }, 1500);
            } else if (isExamMain) {
                const task = gs('examTask', null);
                let urlExamId = '';
                try { urlExamId = String(new URLSearchParams(location.search).get('Tk_Cl_Id') || '').toLowerCase(); } catch (e) {}
                const taskExamId = String((task && task.examId) || '').toLowerCase();
                const taskMatches = !!task
                    && ['entry', 'opening', 'exam'].includes(task.stage)
                    && (!urlExamId || !taskExamId || urlExamId === taskExamId);
                if (phase === Phase.RUNNING && taskMatches) {
                    Panel.setStatus('考试页 — 自动答题并提交中...');
                    Panel.addLog('检测到自动考试任务，开始自动答题并提交');
                    if (task.stage !== 'exam') {
                        task.stage = 'exam';
                        task.startedAt = task.startedAt || Date.now();
                        ss('examTask', task);
                    }
                    setTimeout(() => { Panel.solveExam(true); }, 800);
                } else {
                    Panel.setStatus('考试页 — 点击“一键填入正确答案”（不会自动提交）');
                }
            } else if (phase === Phase.RUNNING) {
                Panel.showStop();
                Panel.setStatus('运行中...');
                await this.dispatch();
            } else if (phase === Phase.DONE) {
                Panel.setStatus('全部完成！');
            } else {
                Panel.setStatus('就绪 — 在首页或专题/课程列表页点击"开始刷课"');
            }
        },

        async start() {
            log('用户点击开始');
            Panel.addLog('开始自动化');
            await this.dispatch();
        },

        async dispatch() {
            if (isExamMain || isExamMessage || isExamHelper) return;
            if (isSubjectList) {
                await handleSubjectList();
            } else if (isSubjectDetail) {
                await handleSubjectDetail();
            } else if (isCourseDetail) {
                await handleCourseDetail();
            } else if (isVideoPage) {
                await handleVideoPage();
            } else {
                await handleEntryNavigation();
            }
        },
    };

    Router.init();

})();
