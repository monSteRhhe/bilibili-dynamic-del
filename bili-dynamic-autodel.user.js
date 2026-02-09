// ==UserScript==
// @name         Bili.Dynamic.AutoDel.v2
// @namespace    https://github.com/
// @version      2026.02.08
// @description  删除B站转发的已开奖动态和源动态已被删除的动态，报告含源动态链接、博主信息
// @author       monSteRhhe
// @match        http*://*.bilibili.com/*
// @icon         https://www.bilibili.com/favicon.ico
// @grant        GM_info
// @grant        GM_addStyle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_notification
// @grant        GM_registerMenuCommand
// @grant        GM_download
// @run-at       document-end
// @require      https://unpkg.com/axios/dist/axios.min.js
// ==/UserScript==
/* globals axios */

(function() {
    'use strict';

    if (window.biliDynamicAutoDelLoaded) {
        console.log('Bili.Dynamic.AutoDel 已加载，跳过重复执行');
        return;
    }
    window.biliDynamicAutoDelLoaded = true;

    if (window.self !== window.top) {
        console.log('在iframe中，跳过执行');
        return;
    }

    const CONFIG = {
        REQUEST_DELAY: 3000,
        RETRY_DELAY: 5000,
        MAX_RETRIES: 2,
        BATCH_SIZE: 5,
        PAUSE_CHECK_INTERVAL: 1000,
        MEMORY_CLEANUP_INTERVAL: 10,
        LOTTERY_API_TIMEOUT: 8000
    };

    let isRunning = false;
    let isPaused = false;
    let retryCounts = {};
    let menuCommandsRegistered = false;
    let progressData = {
        currentPage: 0,
        processedItems: 0,
        deletedItems: 0,
        unfollowedUsers: 0,
        currentStatus: '等待中',
        mode: '',
        startTime: null,
        endTime: null,
        deletedDetails: [],
        logs: []
    };

    // 成功取关的用户（用于报告）
    window.unfollowedSuccessList = [];

    function getLotteryApiRetries() {
        const retries = GM_getValue('lottery-api-retries');
        return retries === undefined ? 2 : parseInt(retries, 10);
    }

    function initSettings() {
        if (GM_getValue('set-unfollow') === undefined) GM_setValue('set-unfollow', false);
        if (GM_getValue('unfollow-list') === undefined) GM_setValue('unfollow-list', []);
        if (GM_getValue('auto-pause') === undefined) GM_setValue('auto-pause', false);
        if (GM_getValue('export-path') === undefined) GM_setValue('export-path', 'BiliDynamicCleaner');
        if (GM_getValue('lottery-api-retries') === undefined) GM_setValue('lottery-api-retries', 2);
    }

    function getCSRFToken() {
        const match = document.cookie.match(/(^|;\s*)bili_jct=([^;]*)/);
        if (match) return match[2];
        try {
            const localData = JSON.parse(localStorage.getItem('bp_t_offset') || '{}');
            if (localData.csrf) return localData.csrf;
        } catch (e) {}
        return null;
    }

    function getUserID() {
        const match = document.cookie.match(/(^|;\s*)DedeUserID=([^;]*)/);
        return match ? match[2] : null;
    }

    function mapDynamicType(dynamicType) {
        const typeMap = {
            'DYNAMIC_TYPE_FORWARD': 1,
            'DYNAMIC_TYPE_AV': 8,
            'DYNAMIC_TYPE_DRAW': 2,
            'DYNAMIC_TYPE_WORD': 4,
            'DYNAMIC_TYPE_ARTICLE': 64,
            'DYNAMIC_TYPE_MUSIC': 256,
            'DYNAMIC_TYPE_LIVE_RCMD': 2048
        };
        if (dynamicType === 'DYNAMIC_TYPE_FORWARD' || dynamicType === 'FORWARD') return 1;
        return typeMap[dynamicType] || 1;
    }

    function getBeforeDate(num) {
        const d = new Date();
        d.setDate(d.getDate() - num);
        const year = d.getFullYear(), month = d.getMonth()+1, day = d.getDate();
        return `${year}-${month<10?'0'+month:month}-${day<10?'0'+day:day}`;
    }

    function timestampToDate(ts) {
        if (!ts) return '';
        const d = new Date(ts * 1000);
        const year = d.getFullYear(), month = d.getMonth()+1, day = d.getDate();
        return `${year}-${month<10?'0'+month:month}-${day<10?'0'+day:day}`;
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function formatTime(ms) {
        const total = Math.floor(ms / 1000);
        const m = Math.floor(total / 60), s = total % 60;
        return `${m.toString().padStart(2,'0')}:${s.toString().padStart(2,'0')}`;
    }

    function getDynamicContent(data) {
        try {
            if (!data.orig) return '[无源动态]';
            const m = data.orig.modules;
            if (!m) return '[无法获取内容]';
            let txt = '';
            if (m.module_dynamic?.desc?.text) txt = m.module_dynamic.desc.text;
            else if (m.module_content?.desc?.text) txt = m.module_content.desc.text;
            if (txt.length > 100) txt = txt.substring(0,100) + '...';
            return txt || '[无文本内容]';
        } catch(e) { return '[内容解析错误]'; }
    }

    async function getForwardDynamicDateWithRetry(data, dynamicId, maxRetries=3) {
        let retry = 0;
        while (retry < maxRetries) {
            try {
                let ts = null;
                if (data.modules?.module_author?.pub_ts) ts = data.modules.module_author.pub_ts;
                else if (data.modules?.module_author?.pubtime) ts = data.modules.module_author.pubtime;
                else if (data.pub_ts) ts = data.pub_ts;
                else if (data.pubtime) ts = data.pubtime;
                else if (data.ctime) ts = data.ctime;
                else if (data.timestamp) ts = data.timestamp;
                if (ts) return {success:true, timestamp:ts, date:timestampToDate(ts), retries:retry};
                retry++;
                await sleep(CONFIG.RETRY_DELAY);
            } catch(e) { retry++; await sleep(CONFIG.RETRY_DELAY); }
        }
        return {success:false, timestamp:null, date:null, retries:retry};
    }

    async function checkLotteryStatus(dynamicId, index) {
        const url = `https://api.vc.bilibili.com/lottery_svr/v1/lottery_svr/lottery_notice?business_type=4&business_id=${dynamicId}`;
        let retry = 0;
        const max = getLotteryApiRetries();
        while (retry <= max) {
            try {
                const res = await axios({url, timeout:CONFIG.LOTTERY_API_TIMEOUT, withCredentials:true,
                    headers:{'User-Agent':navigator.userAgent,'Referer':'https://www.bilibili.com/','Origin':'https://www.bilibili.com'}});
                if (res.data.code === 0) {
                    if (!res.data.data) return {success:true, isLottery:false, status:'非抽奖', rawData:null, retries:retry};
                    const st = res.data.data.status;
                    return {success:true, isLottery:st!=null, status:st??'非抽奖', rawData:res.data.data, retries:retry};
                } else if (res.data.code === -400 || res.data.code === -9999) {
                    return {success:true, isLottery:false, status:'非抽奖', rawData:null, retries:retry};
                } else throw new Error(`code ${res.data.code}`);
            } catch(e) {
                if (retry >= max) {
                    let typ = '未知错误', code = 'UNKNOWN';
                    if (e.response) { typ = `HTTP ${e.response.status}`; code = `HTTP_${e.response.status}`; }
                    else if (e.code === 'ECONNABORTED') { typ='请求超时'; code='TIMEOUT'; }
                    else if (e.message.includes('Network')) { typ='网络错误'; code='NETWORK_ERROR'; }
                    return {success:false, isLottery:null, status:'查询失败', rawData:null, retries:retry, error:{type:typ,code:code,message:e.message}};
                }
                retry++;
                await sleep(CONFIG.RETRY_DELAY * retry);
            }
        }
        return {success:false, status:'查询失败', retries:retry};
    }

    function addStylesOnce() {
        if (document.getElementById('bili-dynamic-autodel-styles')) return;
        const el = document.createElement('style');
        el.id = 'bili-dynamic-autodel-styles';
        el.textContent = `
.setting-popup{position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,.5);z-index:10000;display:flex;justify-content:center;align-items:center}
.setting-content{position:relative;width:450px;max-width:90%;background:#efecfa;border-radius:12px;padding:25px;box-shadow:0 8px 32px rgba(0,0,0,.25)}
.setting-header{font-size:24px;font-weight:700;padding:10px 0 15px;margin-bottom:15px;border-bottom:2px solid #ddd;text-align:center;color:#00a1d6}
.setting-body{background:#fff;border-radius:10px;padding:15px;overflow-y:auto;max-height:60vh}
.setting-item{padding:15px 20px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #f0f0f0}
.setting-item:last-child{border-bottom:none}
.setting-item label{font-weight:700;flex:1}
.help-text{font-size:12px;color:#666;margin-top:5px;font-weight:400}
.setting-footer{display:flex;justify-content:flex-end;gap:12px;padding-top:20px;margin-top:15px;border-top:1px solid #ddd}
.setting-footer button{cursor:pointer;border-radius:6px;border:none;height:38px;min-width:90px;padding:0 24px;font-size:15px}
.primary-btn{background:#00a1d6;color:#fff}
.secondary-btn{background:#f0f0f0;color:#666}
#bili-dynamic-progress-panel{position:fixed;top:20px;right:20px;width:380px;background:#fff;border-radius:12px;box-shadow:0 8px 32px rgba(0,0,0,.15);z-index:9999;border:1px solid #e0e0e0;overflow:hidden}
#bili-dynamic-progress-panel.collapsed{transform:translateX(calc(100% + 20px));opacity:0;pointer-events:none;visibility:hidden}
.progress-header{background:linear-gradient(135deg,#00a1d6,#008cba);color:#fff;padding:14px 18px;display:flex;justify-content:space-between;align-items:center;font-weight:600}
.progress-body{padding:20px}
.status-text{font-size:14px;color:#666;margin-bottom:8px}
.current-status{font-size:16px;font-weight:700;color:#00a1d6;padding:8px 14px;background:linear-gradient(to right,#f0f7ff,#e6f3ff);border-radius:8px;border-left:4px solid #00a1d6}
.stats-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px;margin-bottom:20px}
.stat-item{background:linear-gradient(135deg,#f8f9fa,#f0f3f5);padding:14px;border-radius:8px;text-align:center;border:1px solid #e9ecef}
.stat-label{font-size:12px;color:#666;margin-bottom:6px}
.stat-value{font-size:20px;font-weight:700;color:#00a1d6}
.detailed-stats{background:#f8f9fa;border-radius:8px;padding:15px;margin-bottom:20px}
.stat-row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #eee}
.stat-row:last-child{border-bottom:none}
.progress-time{font-size:13px;color:#888;text-align:center;margin-top:15px;padding-top:15px;border-top:1px solid #eee}
.progress-actions{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:20px}
.progress-actions button{padding:10px 12px;border:none;border-radius:6px;cursor:pointer;font-size:14px}
.pause-btn{background:#ff9800;color:#fff}
.stop-btn{background:#f25d8e;color:#fff}
.hide-details-btn{background:#f0f0f0;color:#666}
.export-btn{background:#4caf50;color:#fff;grid-column:span 3}
.progress-logs{margin-top:20px;max-height:250px;overflow-y:auto;border:1px solid #e0e0e0;border-radius:8px;padding:15px;background:#fafafa}
.log-item{font-size:12px;padding:8px 12px;margin-bottom:6px;border-left:4px solid #00a1d6;background:#fff;border-radius:4px}
.log-item.error{border-left-color:#f25d8e;color:#d32f2f;background:#fff5f5}
.log-item.success{border-left-color:#4caf50;color:#2e7d32;background:#f1f8e9}
.log-item.warning{border-left-color:#ff9800;color:#ef6c00;background:#fff3e0}
.log-item.info{border-left-color:#00a1d6;color:#1976d2;background:#e3f2fd}
.log-time{color:#999;margin-right:10px;font-family:monospace;font-size:11px}
        `;
        document.head.appendChild(el);
    }

    function createProgressPanel() {
        const old = document.getElementById('bili-dynamic-progress-panel');
        if (old) old.remove();
        const panel = document.createElement('div');
        panel.id = 'bili-dynamic-progress-panel';
        panel.className = 'collapsed';
        panel.innerHTML = `
<div class="progress-header"><div class="title">动态清理进度</div><button class="close-panel-btn">×</button></div>
<div class="progress-body">
<div class="progress-status"><div class="status-text">当前状态：</div><div class="current-status" id="progress-current-status">等待中</div></div>
<div class="stats-grid">
<div class="stat-item"><div class="stat-label">当前模式</div><div class="stat-value" id="progress-mode">-</div></div>
<div class="stat-item"><div class="stat-label">处理页数</div><div class="stat-value" id="progress-pages">0</div></div>
<div class="stat-item"><div class="stat-label">已处理动态</div><div class="stat-value" id="progress-processed">0</div></div>
<div class="stat-item"><div class="stat-label">已删除动态</div><div class="stat-value" id="progress-deleted">0</div></div>
</div>
<div class="detailed-stats">
<div class="stat-row"><span>取关用户：</span><span id="progress-unfollowed">0</span></div>
<div class="stat-row"><span>删除记录：</span><span id="progress-details-count">0 条</span></div>
</div>
<div class="progress-time" id="progress-time">运行时间: 00:00</div>
<div class="progress-logs" id="progress-logs"></div>
<div class="progress-actions">
<button class="pause-btn">⏸️ 暂停</button><button class="stop-btn">⏹️ 停止</button><button class="hide-details-btn">📋 隐藏详情</button>
<button class="export-btn">📊 导出清理报告</button>
</div>
</div>
        `;
        document.body.appendChild(panel);
        panel.querySelector('.close-panel-btn').addEventListener('click', hideProgressPanel);
        panel.querySelector('.pause-btn').addEventListener('click', togglePause);
        panel.querySelector('.stop-btn').addEventListener('click', stopProcessing);
        panel.querySelector('.hide-details-btn').addEventListener('click', hideProgressDetails);
        panel.querySelector('.export-btn').addEventListener('click', exportReport);
        return panel;
    }

    function showProgressPanel() {
        let p = document.getElementById('bili-dynamic-progress-panel');
        if (!p) p = createProgressPanel();
        p.classList.remove('collapsed');
        updateProgressDisplay();
    }

    function hideProgressPanel() {
        const p = document.getElementById('bili-dynamic-progress-panel');
        if (p) p.remove();
    }

    function hideProgressDetails() {
        const logs = document.getElementById('progress-logs');
        const btn = document.querySelector('.hide-details-btn');
        if (!logs || !btn) return;
        logs.classList.toggle('hidden');
        btn.textContent = logs.classList.contains('hidden') ? '📋 显示详情' : '📋 隐藏详情';
    }

    function togglePause() {
        isPaused = !isPaused;
        progressData.currentStatus = isPaused ? '已暂停' : '正在运行';
        updateProgressDisplay();
        addProgressLog(isPaused ? '处理已暂停' : '处理已继续', isPaused ? 'warning' : 'info');
        const btn = document.querySelector('.pause-btn');
        if (btn) btn.innerHTML = isPaused ? '▶️ 继续' : '⏸️ 暂停';
    }

    function updateProgressDisplay() {
        const p = document.getElementById('bili-dynamic-progress-panel');
        if (!p) return;
        const $ = s => p.querySelector(s);
        $('#progress-current-status').textContent = progressData.currentStatus;
        $('#progress-mode').textContent = progressData.mode || '-';
        $('#progress-pages').textContent = progressData.currentPage;
        $('#progress-processed').textContent = progressData.processedItems;
        $('#progress-deleted').textContent = progressData.deletedItems;
        $('#progress-unfollowed').textContent = progressData.unfollowedUsers;
        $('#progress-details-count').textContent = `${progressData.deletedDetails.length} 条`;
        if (progressData.startTime) {
            const e = Date.now() - progressData.startTime;
            $('#progress-time').textContent = `运行时间: ${formatTime(e)}`;
        }
    }

    function addProgressLog(msg, type='info', dynId=null) {
        const cont = document.getElementById('progress-logs');
        if (!cont) return;
        const now = new Date();
        const t = `${now.getHours().toString().padStart(2,'0')}:${now.getMinutes().toString().padStart(2,'0')}:${now.getSeconds().toString().padStart(2,'0')}`;
        const item = document.createElement('div');
        item.className = `log-item ${type}`;
        const suffix = dynId ? `[动态ID: ${dynId}] ` : '';
        item.innerHTML = `<span class="log-time">${t}</span><span>${suffix}${msg}</span>`;
        cont.appendChild(item);
        cont.scrollTop = cont.scrollHeight;
        progressData.logs.push({ts:new Date(), msg, type, dynId});
    }

    // 核心修改：删除记录加入源动态链接、博主名称、UID
    function addDeleteRecord(data, reason) {
        const content = getDynamicContent(data);
        // 获取源动态信息（兼容异常情况）
        let sourceLink = '源动态已删除';
        let bloggerName = '未知博主';
        let bloggerUID = '未知UID';
        
        if (data.orig) {
            // 拼接源动态链接
            if (data.orig.id_str) {
                sourceLink = `https://t.bilibili.com/${data.orig.id_str}`;
            }
            // 获取博主信息
            if (data.orig.modules?.module_author) {
                bloggerName = data.orig.modules.module_author.name || '未知博主';
                bloggerUID = data.orig.modules.module_author.mid ? data.orig.modules.module_author.mid.toString() : '未知UID';
            }
        }

        progressData.deletedDetails.push({
            timestamp: new Date().toLocaleString(),
            dynamicId: data.id_str || '未知',
            content, 
            reason, 
            type: data.type || '未知',
            sourceLink, // 新增：源动态链接
            bloggerName, // 新增：博主名称
            bloggerUID // 新增：博主UID
        });
        addProgressLog(`删除记录: ${content.substring(0,50)}...`, 'success', data.id_str);
    }

    function initProgressData(mode) {
        progressData = {
            currentPage:0, processedItems:0, deletedItems:0, unfollowedUsers:0,
            currentStatus:'初始化...', mode, startTime:Date.now(), endTime:null,
            deletedDetails:[], logs:[]
        };
        window.unfollowedSuccessList = [];
        const logs = document.getElementById('progress-logs');
        if (logs) { logs.innerHTML = ''; logs.classList.remove('hidden'); }
        const pauseBtn = document.querySelector('.pause-btn');
        if (pauseBtn) pauseBtn.innerHTML = '⏸️ 暂停';
        updateProgressDisplay();
        addProgressLog(`开始执行 ${mode} 模式`, 'info');
    }

    // 核心修改：报告中显示源动态链接、博主名称、UID
    function generateReport() {
        if (!progressData.endTime && progressData.startTime) progressData.endTime = Date.now();
        const used = progressData.endTime ? progressData.endTime - progressData.startTime : 0;
        const m = Math.floor(used / 60000), s = Math.floor((used % 60000)/1000);

        let delText = '\n\n========== 删除的动态详情 ==========\n';
        if (progressData.deletedDetails.length === 0) delText += '\n本次未删除任何动态。';
        else progressData.deletedDetails.forEach((r,i) => {
            delText += `\n[${i+1}] ${r.timestamp}
   转发动态ID: ${r.dynamicId}
   源动态链接: ${r.sourceLink}
   博主名称: ${r.bloggerName}
   博主UID: ${r.bloggerUID}
   删除原因: ${r.reason}
   动态内容: ${r.content}
----------------------------------------`;
        });

        let unfText = '\n\n========== 已取关博主详情 ==========\n';
        const list = window.unfollowedSuccessList || [];
        if (list.length === 0) unfText += '\n本次未取关任何博主。';
        else list.forEach((u,i) => {
            unfText += `\n[${i+1}] 昵称: ${u.name}
   UID: ${u.uid}
----------------------------------------`;
        });

        return `
╔══════════════════════════════════════╗
║         B站动态清理执行报告         ║
╠══════════════════════════════════════╣
║ 执行模式：${progressData.mode.padEnd(22)} ║
║ 运行时间：${m}分${s}秒                      ║
║ API重试：${getLotteryApiRetries()}次                        ║
╠══════════════════════════════════════╣
║ 处理页数：${String(progressData.currentPage).padEnd(22)} ║
║ 处理动态：${String(progressData.processedItems).padEnd(22)} ║
║ 删除动态：${String(progressData.deletedItems).padEnd(22)} ║
║ 取关用户：${String(progressData.unfollowedUsers).padEnd(22)} ║
╚══════════════════════════════════════╝

执行时间：${new Date().toLocaleString()}
${delText}
${unfText}

注意：删除操作不可恢复，取关前请确认。
`;
    }

    function exportReport() {
        const rep = generateReport();
        const ts = new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
        const name = `B站动态清理报告_${ts}.txt`;
        try {
            GM_download({
                url: 'data:text/plain;charset=utf-8,' + encodeURIComponent(rep),
                name, saveAs: true,
                onload: () => { addProgressLog(`报告已导出: ${name}`, 'success'); sendNotification('导出成功', 'success'); },
                onerror: (e) => { console.log('报告',rep); addProgressLog('导出失败，已输出到控制台', 'warning'); }
            });
        } catch(e) { console.log('报告',rep); addProgressLog('导出失败，已输出到控制台', 'warning'); }
    }

    async function getDynamics(duid, offset, mode, input) {
        if (isRunning) { sendNotification('已有任务运行中'); return; }
        isRunning = true; isPaused = false;
        initProgressData(mode); showProgressPanel();
        try {
            let page = 0, total = 0;
            while (isRunning) {
                while (isPaused && isRunning) await sleep(CONFIG.PAUSE_CHECK_INTERVAL);
                if (!isRunning) break;
                page++; progressData.currentPage = page;
                progressData.currentStatus = `处理第 ${page} 页`;
                updateProgressDisplay();
                const res = await processDynamicPage(duid, offset, mode, input, page);
                if (!res) break;
                total += res.processedItems;
                progressData.processedItems = total;
                offset = res.nextOffset;
                if (page % CONFIG.MEMORY_CLEANUP_INTERVAL === 0) cleanupMemory();
                if (GM_getValue('auto-pause') && page % 10 === 0) { togglePause(); sendNotification('已处理10页，自动暂停', 'warning'); }
                if (!offset) break;
                await sleep(CONFIG.REQUEST_DELAY);
            }
            progressData.currentStatus = isRunning ? '处理完成' : '已停止';
            if (isRunning && GM_getValue('set-unfollow')) { await sleep(2000); await unfollowUser(); }
            if (isRunning) progressData.endTime = Date.now();
        } catch(e) {
            progressData.currentStatus = '出错';
            addProgressLog(`错误: ${e.message}`, 'error');
        } finally { isRunning = false; updateProgressDisplay(); }
    }

    async function processDynamicPage(duid, offset, mode, input, pageNum) {
        const url = `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?offset=${offset}&host_mid=${duid}`;
        try {
            const res = await axios({url, withCredentials:true, timeout:10000});
            if (res.data.code !== 0) {
                if (res.data.code === -352) {
                    const k = `page_${pageNum}`;
                    retryCounts[k] = (retryCounts[k]||0)+1;
                    if (retryCounts[k] <= CONFIG.MAX_RETRIES) {
                        addProgressLog(`频率限制，${CONFIG.RETRY_DELAY/1000}秒后重试`, 'warning');
                        await sleep(CONFIG.RETRY_DELAY);
                        return processDynamicPage(duid, offset, mode, input, pageNum);
                    }
                }
                addProgressLog(`获取失败: ${res.data.message}`, 'error');
                return null;
            }
            const items = res.data.data.items || [];
            if (items.length === 0) return null;
            const batches = [];
            for (let i=0;i<items.length;i+=CONFIG.BATCH_SIZE) batches.push(items.slice(i,i+CONFIG.BATCH_SIZE));
            let proc = 0, del = 0;
            for (const b of batches) {
                while (isPaused && isRunning) await sleep(CONFIG.PAUSE_CHECK_INTERVAL);
                if (!isRunning) break;
                const r = await processDynamicBatch(b, mode, input);
                proc += r.processed; del += r.deleted;
                await sleep(1000);
            }
            progressData.deletedItems += del;
            updateProgressDisplay();
            return {processedItems: proc, nextOffset: res.data.data.offset};
        } catch(e) {
            addProgressLog(`页面处理失败: ${e.message}`, 'error');
            return null;
        }
    }

    async function processDynamicBatch(batch, mode, input) {
        const tasks = batch.map((d,i) => processSingleDynamic(d, mode, input, i));
        const results = await Promise.allSettled(tasks);
        let proc = 0, del = 0;
        results.forEach(r => { if (r.status === 'fulfilled') { proc++; if (r.value) del++; } });
        return {processed: proc, deleted: del};
    }

    async function processSingleDynamic(data, mode, input, index) {
        const id = data.id_str;
        if (!data.orig && data.type !== 'DYNAMIC_TYPE_FORWARD') { addProgressLog('非转发，跳过', 'info', id); return false; }
        try {
            // 自动模式：源被删 / 已开奖
            if (mode === 'auto') {
                if (!data.orig.id_str) {
                    addProgressLog('源动态已删除，删除', 'info', id);
                    const ok = await deleteDynamic(data, '源动态已删除');
                    if (ok && GM_getValue('set-unfollow') && data.orig.modules?.module_author?.following) saveUnfollowUser(data);
                    return ok;
                } else {
                    const lret = await checkLotteryStatus(data.orig.id_str, index);
                    if (!lret.success) { addProgressLog('抽奖查询失败，跳过', 'error', id); return false; }
                    if (lret.isLottery && lret.status === 2) {
                        addProgressLog('源动态已开奖，删除', 'info', id);
                        const ok = await deleteDynamic(data, '已开奖');
                        if (ok && GM_getValue('set-unfollow') && data.orig.modules?.module_author?.following) saveUnfollowUser(data);
                        return ok;
                    } else { addProgressLog('非已开奖，跳过', 'info', id); return false; }
                }
            }

            // 指定用户
            if (mode === 'user') {
                const kw = input.split(',').map(x=>x.trim());
                const name = data.orig.modules.module_author.name;
                const uid = data.orig.modules.module_author.mid+'';
                if (kw.includes(name) || kw.includes(uid)) {
                    addProgressLog(`匹配用户 ${name}，删除`, 'info', id);
                    const ok = await deleteDynamic(data, `指定用户: ${name}`);
                    if (ok && GM_getValue('set-unfollow') && data.orig.modules.module_author.following) saveUnfollowUser(data);
                    return ok;
                }
                return false;
            }

            // 天数前
            if (mode === 'days_ago') {
                const days = parseInt(input);
                if (isNaN(days) || days <= 0) { addProgressLog('天数无效', 'error', id); return false; }
                const dret = await getForwardDynamicDateWithRetry(data, id, 3);
                if (!dret.success) { addProgressLog('获取日期失败，跳过', 'error', id); return false; }
                const cutoff = getBeforeDate(days);
                if (dret.date > cutoff) { addProgressLog(`日期过新(${dret.date} > ${cutoff})，跳过`, 'info', id); return false; }
                if (!data.orig.id_str) {
                    addProgressLog('日期达标+源已删，删除', 'info', id);
                    const ok = await deleteDynamic(data, `${days}天前+源已删`);
                    if (ok && GM_getValue('set-unfollow') && data.orig.modules?.module_author?.following) saveUnfollowUser(data);
                    return ok;
                } else {
                    const lret = await checkLotteryStatus(data.orig.id_str, index);
                    if (!lret.success) { addProgressLog('抽奖查询失败，跳过', 'error', id); return false; }
                    if (!lret.isLottery || lret.status === 2) {
                        addProgressLog('日期达标，删除', 'info', id);
                        const ok = await deleteDynamic(data, `${days}天前`);
                        if (ok && GM_getValue('set-unfollow') && data.orig.modules.module_author.following) saveUnfollowUser(data);
                        return ok;
                    } else { addProgressLog('未开奖，跳过', 'info', id); return false; }
                }
            }
        } catch(e) { addProgressLog(`处理异常: ${e.message}`, 'error', id); }
        return false;
    }

    async function deleteDynamic(item, reason) {
        const csrf = getCSRFToken();
        if (!csrf) { addProgressLog('缺少CSRF，重新登录', 'error', item.id_str); return false; }
        const id = item.id_str;
        if (!id) { addProgressLog('无动态ID', 'error'); return false; }
        const type = mapDynamicType(item.type);
        const url = `https://api.bilibili.com/x/dynamic/feed/operate/remove?platform=web&csrf=${csrf}`;
        const body = {dyn_id_str:id, dyn_type:type, rid_str:id};
        let retry = 0; const max = 3;
        while (retry < max) {
            try {
                const res = await axios({method:'post', url, data:body, withCredentials:true, timeout:10000,
                    headers:{'Content-Type':'application/json'}});
                if (res.data.code === 0 || res.data.code === '0') {
                    addProgressLog('删除成功', 'success', id);
                    addDeleteRecord(item, reason);
                    return true;
                }
                if (res.data.code === -404) { addProgressLog('已删除', 'warning', id); addDeleteRecord(item, reason+'(已删)'); return true; }
                if (res.data.code === 4128002) { retry++; await sleep(5000*(retry+1)); continue; }
                retry++; await sleep(2000*(retry+1));
            } catch(e) { retry++; await sleep(2000*(retry+1)); }
        }
        addProgressLog('删除失败（达最大重试）', 'error', id);
        return false;
    }

    // 保存取关用户（昵称+UID）
    function saveUnfollowUser(data) {
        const list = GM_getValue('unfollow-list');
        const uid = data.orig.modules.module_author.mid+'';
        const name = data.orig.modules.module_author.name || '未知用户';
        // 兼容旧数据
        const fmt = list.map(i => typeof i === 'string' ? {uid:i, name:'旧数据'} : i);
        const exists = fmt.some(i => i.uid === uid);
        if (!exists) { fmt.push({uid,name}); GM_setValue('unfollow-list', fmt); addProgressLog(`待取关: ${name}(${uid})`, 'info'); }
    }

    // 执行取关，记录成功的用户到报告
    async function unfollowUser() {
        const url = 'https://api.bilibili.com/x/relation/modify';
        const raw = GM_getValue('unfollow-list');
        const list = raw.map(i => typeof i === 'string' ? {uid:i, name:'旧数据'} : i);
        if (list.length === 0) { addProgressLog('无待取关用户', 'info'); return; }
        addProgressLog(`开始取关 ${list.length} 人`, 'info');
        let ok = 0, fail = [];
        window.unfollowedSuccessList = [];
        for (const u of list) {
            while (isPaused && isRunning) await sleep(CONFIG.PAUSE_CHECK_INTERVAL);
            if (!isRunning) break;
            try {
                const csrf = getCSRFToken();
                if (!csrf) { fail.push(u); continue; }
                const res = await axios({
                    method:'post', url, withCredentials:true, timeout:10000,
                    data:new URLSearchParams({fid:u.uid, act:'2', re_src:'11', csrf})
                });
                if (res.data.code === 0) {
                    ok++; window.unfollowedSuccessList.push(u);
                    addProgressLog(`取关成功: ${u.name}(${u.uid})`, 'success');
                    progressData.unfollowedUsers = ok;
                    updateProgressDisplay();
                } else { fail.push(u); addProgressLog(`取关失败: ${u.name}(${u.uid}) | ${res.data.message}`, 'error'); }
            } catch(e) { fail.push(u); addProgressLog(`取关异常: ${u.name}(${u.uid}) | ${e.message}`, 'error'); }
            if (u !== list[list.length-1]) await sleep(3000);
        }
        GM_setValue('unfollow-list', []);
        let msg = `取关完成：成功${ok}，失败${fail.length}`;
        if (fail.length>0) msg += `\n失败：${fail.map(i=>`${i.name}(${i.uid})`).join(', ')}`;
        addProgressLog(msg, fail.length>0?'warning':'success');
    }

    function cleanupMemory() { if (Object.keys(retryCounts).length > 100) { Object.keys(retryCounts).slice(0,50).forEach(k=>delete retryCounts[k]); } }
    function stopProcessing() { if (isRunning) { isRunning = false; isPaused = false; progressData.currentStatus = '已停止'; updateProgressDisplay(); addProgressLog('已手动停止', 'warning'); } }
    function sendNotification(msg, type='info') {
        try { GM_notification({text:msg, title:`动态清理 - ${type}`, image:'https://www.bilibili.com/favicon.ico', timeout:4000}); }
        catch(e) { console.log(`[${type}] ${msg}`); }
    }

    // 打开设置页面
    function openSettingWindow() {
        if (document.querySelector('.setting-popup')) return;
        const win = document.createElement('div');
        win.className = 'setting-popup';
        win.innerHTML = `
<div class="setting-content">
<div class="setting-header">设置</div>
<div class="setting-body">
<div class="setting-group">
<div class="setting-group-title">⚙️ 基础设置</div>
<div class="setting-item">
<label for="set-unfollow">启用取关功能<div class="help-text">删除动态后自动取关原作者</div></label>
<div class="checkbox-container"><input type="checkbox" id="set-unfollow" /></div>
</div>
<div class="setting-item">
<label for="auto-pause">自动暂停<div class="help-text">每处理10页自动暂停，需要手动继续</div></label>
<div class="checkbox-container"><input type="checkbox" id="auto-pause" /></div>
</div>
</div>
<div class="setting-group">
<div class="setting-group-title">🔧 API设置</div>
<div class="setting-item">
<label for="lottery-api-retries">抽奖API重试次数<div class="help-text">查询失败后的重试次数 (0-5)</div></label>
<input type="number" id="lottery-api-retries" min="0" max="5" />
</div>
</div>
<div class="setting-group">
<div class="setting-group-title">💾 数据管理</div>
<div class="setting-item">
<label>取关列表<div class="help-text">当前待取关：<span id="unfollow-count">0</span> 人</div></label>
<button id="clear-unfollow">清空</button>
</div>
</div>
</div>
<div class="setting-footer">
<button class="secondary-btn setting-close">取消</button>
<button class="primary-btn setting-save">保存设置</button>
</div>
</div>
        `;
        document.body.appendChild(win);
        
        // 填充当前设置
        const unfollowChk = document.getElementById('set-unfollow');
        const autoPauseChk = document.getElementById('auto-pause');
        const retryInput = document.getElementById('lottery-api-retries');
        const countSpan = document.getElementById('unfollow-count');
        const clearBtn = document.getElementById('clear-unfollow');
        
        unfollowChk.checked = GM_getValue('set-unfollow');
        autoPauseChk.checked = GM_getValue('auto-pause');
        retryInput.value = getLotteryApiRetries();
        const list = GM_getValue('unfollow-list');
        countSpan.textContent = list.length;
        
        // 事件绑定
        win.querySelector('.setting-close').addEventListener('click', closeSettingWindow);
        win.querySelector('.setting-save').addEventListener('click', () => {
            GM_setValue('set-unfollow', unfollowChk.checked);
            GM_setValue('auto-pause', autoPauseChk.checked);
            const retries = parseInt(retryInput.value);
            if (isNaN(retries) || retries<0 || retries>5) { sendNotification('重试次数必须0-5', 'error'); return; }
            GM_setValue('lottery-api-retries', retries);
            sendNotification('设置已保存', 'success');
            closeSettingWindow();
        });
        clearBtn.addEventListener('click', () => {
            if (confirm('确定清空待取关列表？')) {
                GM_setValue('unfollow-list', []);
                countSpan.textContent = '0';
                sendNotification('已清空', 'success');
            }
        });
        win.addEventListener('click', e => { if (e.target === win) closeSettingWindow(); });
    }
    
    // 关闭设置页面
    function closeSettingWindow() {
        const win = document.querySelector('.setting-popup');
        if (win) win.remove();
    }

    async function start(mode) {
        if (isRunning) { sendNotification('已有任务'); return; }
        const duid = getUserID();
        if (!duid) { sendNotification('请先登录B站', 'error'); return; }
        let input = '';
        if (mode === 'user') { input = prompt('输入用户名/UID，多目标用英文逗号分隔'); if (!input) return; }
        if (mode === 'days_ago') { input = prompt('删除多少天前的动态？（数字）'); if (!input || isNaN(parseInt(input)) || parseInt(input)<=0) return; }
        if (!confirm(`确认开始【${mode}】模式？\n删除不可恢复`)) return;
        await getDynamics(duid, '', mode, input);
    }

    function registerMenuCommands() {
        if (menuCommandsRegistered) return;
        GM_registerMenuCommand('🚀 自动清理（已开奖/源删）', () => start('auto'));
        GM_registerMenuCommand('👤 指定用户转发', () => start('user'));
        GM_registerMenuCommand('📅 按天数清理', () => start('days_ago'));
        GM_registerMenuCommand('⚙️ 打开设置', openSettingWindow);
        GM_registerMenuCommand('📊 导出清理报告', exportReport);
        GM_registerMenuCommand('⏸️ 暂停/继续', togglePause);
        GM_registerMenuCommand('⏹️ 停止任务', stopProcessing);
        GM_registerMenuCommand('📈 显示进度面板', showProgressPanel);
        menuCommandsRegistered = true;
    }

    function initScript() {
        initSettings();
        addStylesOnce();
        createProgressPanel();
        registerMenuCommands();
    }

    window.addEventListener('beforeunload', () => {
        const p = document.getElementById('bili-dynamic-progress-panel');
        if (p) p.remove();
        closeSettingWindow();
    });

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initScript);
    else setTimeout(initScript, 1000);

})();
