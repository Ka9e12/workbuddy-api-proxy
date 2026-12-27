/**
 * 凭证存储
 * 管理唯一的 API Key 鉴权、TenantTokenManager 实例及使用统计
 * 支持多个 CodeBuddy 账号凭证自动轮换
 * @module services/codebuddy/credential-store
 */

import {readFileSync, existsSync, mkdirSync} from 'fs';
import {writeJsonAtomic} from '../../utils/atomic-store.js';
import {join} from 'path';
import logger from '../../utils/logger.js';
import {CODEBUDDY_CREDS_DIR} from './config.js';
import {TenantTokenManager} from './tenant-token-manager.js';
import {broadcast} from '../../utils/cluster-broadcaster.js';
import {recordSpend} from './credits-guard.js';

const USAGE_FILE = 'usage.json';
const DAILY_USAGE_FILE = 'daily_usage.json';
const FLASH_WINDOW_FILE = 'flash_window.json';
const QUOTA_WINDOWS_FILE = 'quota-windows.json';
const CREDENTIALS_DIR = 'credentials';
/** 国际站 deepseek-v4.1-flash 的 24h 窗口上限（约 5000 万 token） */
const FLASH_WINDOW_LIMIT = 50000000;
const FLASH_WINDOW_MS = 24 * 60 * 60 * 1000;
const FLASH_WINDOW_MODEL = 'deepseek-v4.1-flash';
/** 无账号信息（老数据 / 测试）时归入的默认账号键 */
const DEFAULT_FLASH_ACCOUNT = 'default';
/** 账号键归一化：凭证文件名优先，空值归入 default */
function flashAccountKey(account) {
    const k = String(account || '').trim();
    return k || DEFAULT_FLASH_ACCOUNT;
}

/** 累加单个用量桶（api_calls / input_tokens / output_tokens / cache_hit_tokens / credit） */
function addUsageCounters(target, source) {
    target.api_calls = (target.api_calls || 0) + (source.api_calls || 0);
    target.input_tokens = (target.input_tokens || 0) + (source.input_tokens || 0);
    target.output_tokens = (target.output_tokens || 0) + (source.output_tokens || 0);
    target.cache_hit_tokens = (target.cache_hit_tokens || 0) + (source.cache_hit_tokens || 0);
    target.credit = (target.credit || 0) + (source.credit || 0);
}

/** 把 source.by_model 增量合并进 target.by_model（不存在则新建） */
function mergeModelBuckets(target, sourceModels) {
    if (!sourceModels || typeof sourceModels !== 'object') return;
    if (!target.by_model) target.by_model = {};
    for (const [modelName, mb] of Object.entries(sourceModels)) {
        if (!mb || typeof mb !== 'object') continue;
        if (!target.by_model[modelName]) {
            target.by_model[modelName] = {api_calls: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, credit: 0};
        }
        addUsageCounters(target.by_model[modelName], mb);
    }
}

/** 把 sourceByRealm 增量合并进 target.by_realm（每个 realm 桶含 by_model 嵌套） */
function mergeRealmMap(target, sourceByRealm) {
    if (!sourceByRealm || typeof sourceByRealm !== 'object') return;
    if (!target.by_realm) target.by_realm = {};
    for (const [realm, bucket] of Object.entries(sourceByRealm)) {
        if (!bucket || typeof bucket !== 'object') continue;
        if (!target.by_realm[realm]) {
            target.by_realm[realm] = {api_calls: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, credit: 0, by_model: {}};
        }
        addUsageCounters(target.by_realm[realm], bucket);
        mergeModelBuckets(target.by_realm[realm], bucket.by_model);
    }
}

/** 把 sourceByAccount 增量合并进 target.by_account（每个账号桶含 by_realm/by_model 嵌套） */
function mergeAccountMap(target, sourceByAccount) {
    if (!sourceByAccount || typeof sourceByAccount !== 'object') return;
    if (!target.by_account) target.by_account = {};
    for (const [account, bucket] of Object.entries(sourceByAccount)) {
        if (!bucket || typeof bucket !== 'object') continue;
        if (!target.by_account[account]) {
            target.by_account[account] = {
                api_calls: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, credit: 0,
                by_realm: {}, by_model: {}
            };
        }
        addUsageCounters(target.by_account[account], bucket);
        mergeRealmMap(target.by_account[account], bucket.by_realm);
        mergeModelBuckets(target.by_account[account], bucket.by_model);
    }
}

class CredentialStore {
    constructor() {
        this.baseDir = join(process.cwd(), CODEBUDDY_CREDS_DIR);
        this.usageFile = join(this.baseDir, USAGE_FILE);
        this.dailyUsageFile = join(this.baseDir, DAILY_USAGE_FILE);
        this.flashWindowFile = join(this.baseDir, FLASH_WINDOW_FILE);
        this.quotaWindowsFile = join(this.baseDir, QUOTA_WINDOWS_FILE);
        this.credentialsDir = join(this.baseDir, CREDENTIALS_DIR);

        // Usage tracking
        this.apiCallCount = 0;
        this.inputTokens = 0;
        this.outputTokens = 0;
        this.cacheHitTokens = 0;
        this.credit = 0;
        this.dirtyCount = 0;
        this.DIRTY_FLUSH_THRESHOLD = 10;

        // Daily usage memory buffer
        this._dailyBuffer = {};
        this._dailyDirtyCount = 0;
        this._DAILY_DIRTY_FLUSH_THRESHOLD = 10;

        // 国际站 flash 24h 窗口状态（按账号独立：首次使用开始计时，24 小时后重置）
        this._flashWindows = {};
        // 尚未落盘的增量：多 worker 下读盘合并时只加增量，避免把已落盘的部分重复累计
        this._flashWindowsPending = {};
        this._flashWindowDirty = 0;

        // 上游 usage.quota 回报的窗口状态（权威数据，按 realm/model/account 存）
        this._quotaWindows = {};
        this._quotaWindowsDirty = 0;

        // Token manager
        this.tokenManager = null;

        this._init();
    }

    _init() {
        // Ensure directories exist
        if (!existsSync(this.baseDir)) mkdirSync(this.baseDir, {recursive: true});
        if (!existsSync(this.credentialsDir)) mkdirSync(this.credentialsDir, {recursive: true});

        // Load usage stats
        this._loadUsage();
        this._loadFlashWindow();
        this._loadQuotaWindows();

        // Create token manager (uses baseDir, credentials subdirectory is created by TenantTokenManager)
        this.tokenManager = new TenantTokenManager(this.baseDir);

        // 启动时清理已删除账号的窗口残留（例如凭证文件已被手动删除、旧版本删除时未清理），
        // 避免历史 flash/quota 窗口继续留在磁盘并被统计/面板读到（无凭证时跳过，保持单测空目录语义）
        try {
            const active = this._activeCredentialFilenames();
            if (active) {
                const orphans = new Set();
                for (const key of Object.keys(this._flashWindows || {})) {
                    if (key !== DEFAULT_FLASH_ACCOUNT && !active.has(key)) orphans.add(key);
                }
                for (const accounts of Object.values(this._quotaWindows || {})) {
                    if (!accounts || typeof accounts !== 'object') continue;
                    for (const key of Object.keys(accounts)) {
                        if (key !== DEFAULT_FLASH_ACCOUNT && !active.has(key)) orphans.add(key);
                    }
                }
                if (orphans.size > 0) this.purgeAccountWindows([...orphans]);
            }
        } catch (err) {
            logger.warn(`Failed to prune orphan account windows: ${err.message}`);
        }

        // 周期落盘兜底：进程被 force kill / 异常退出时来不及走 shutdown flush，
        // 未达阈值的增量（flash 窗口、每日用量、上游 quota 窗口）会直接丢，统计被严重低估。
        // unref 不阻止进程退出；定时器只做脏检查，无增量时零开销。
        if (!this._flushTimer) {
            this._flushTimer = setInterval(() => {
                this._flushDailyUsage();
                this._flushFlashWindow();
                this._flushQuotaWindows();
            }, 30 * 1000);
            if (typeof this._flushTimer.unref === 'function') this._flushTimer.unref();
        }
    }

    _loadUsage() {
        if (existsSync(this.usageFile)) {
            try {
                const data = JSON.parse(readFileSync(this.usageFile, 'utf8'));
                this.apiCallCount = data.api_call_count || 0;
                this.inputTokens = data.input_tokens || 0;
                this.outputTokens = data.output_tokens || 0;
                this.cacheHitTokens = data.cache_hit_tokens || 0;
                this.credit = data.credit || 0;
            } catch {}
        }
    }

    _saveUsage() {
        writeJsonAtomic(this.usageFile, {
            api_call_count: this.apiCallCount,
            input_tokens: this.inputTokens,
            output_tokens: this.outputTokens,
            cache_hit_tokens: this.cacheHitTokens,
            credit: this.credit
        }, {spaces: 2, backup: true});
        this.dirtyCount = 0;
    }

    getTokenManager() {
        return this.tokenManager;
    }

    getNextCredential(opts) {
        return this.tokenManager.getNextCredential(opts);
    }

    peekCredential(opts) {
        return this.tokenManager.peekCredential(opts);
    }

    markLastReturnedRateLimited(durationMs, reason) {
        this.tokenManager.markLastReturnedRateLimited(durationMs, reason);
    }

    getLastReturnedIndex() {
        return this.tokenManager.getLastReturnedIndex();
    }

    hasCredentials() {
        return this.tokenManager.hasCredentials();
    }

    // Usage tracking
    incrementApiCallCount() {
        this.apiCallCount++;
        this.dirtyCount++;
        if (this.dirtyCount >= this.DIRTY_FLUSH_THRESHOLD) {
            this._saveUsage();
        }
    }

    incrementTokenUsage(inputTokens, outputTokens, cacheHitTokens = 0) {
        const capped = Math.min(cacheHitTokens || 0, inputTokens || 0);
        this.inputTokens += inputTokens || 0;
        this.outputTokens += outputTokens || 0;
        this.cacheHitTokens += capped;
        this.dirtyCount++;
        if (this.dirtyCount >= this.DIRTY_FLUSH_THRESHOLD) {
            this._saveUsage();
        }
    }

    incrementCreditUsage(credit = 0) {
        if (!credit) return;
        this.credit += credit;
        this.dirtyCount++;
        if (this.dirtyCount >= this.DIRTY_FLUSH_THRESHOLD) {
            this._saveUsage();
        }
    }

    flushApiCallCounts() {
        if (this.dirtyCount > 0) {
            this._saveUsage();
        }
        this._flushDailyUsage();
        this._flushFlashWindow();
        this._flushQuotaWindows();
    }

    getUsageStats() {
        return {
            api_call_count: this.apiCallCount,
            input_tokens: this.inputTokens,
            output_tokens: this.outputTokens,
            cache_hit_tokens: this.cacheHitTokens,
            credit: this.credit
        };
    }

    // ==================== Daily Usage ====================

    /**
     * 记录每日使用量（仅写内存，达到阈值或 flush 时才写入文件）
     *
     * 除合计外还按站点（realm: cn/intl）与账号（account: 凭证文件名）分账：
     * 国内站与国际站的积分是两套独立的账，同站点多账号的 token 与额度也要能分开看。
     *
     * @param {number} inputTokens
     * @param {number} outputTokens
     * @param {number} [cacheHitTokens]
     * @param {number} [credit]
     * @param {'cn'|'intl'} [realm] 站点；未知时记入 unknown，老数据也按 unknown 处理
     * @param {string} [model] 实际发给上游的模型名；国际站要按模型区分额度（v4.1-flash 有约 5000 万 token / 24h 上限）
     * @param {string} [account] 凭证文件名（多账号统计用）；未知时记入 unknown
     */
    recordDailyUsage(inputTokens, outputTokens, cacheHitTokens = 0, credit = 0, realm = 'unknown', model = 'unknown', account = '') {
        const now = new Date();
        const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const dayKey = String(now.getDate()).padStart(2, '0');

        if (!this._dailyBuffer[monthKey]) this._dailyBuffer[monthKey] = {};
        if (!this._dailyBuffer[monthKey][dayKey]) {
            this._dailyBuffer[monthKey][dayKey] = {
                api_calls: 0,
                input_tokens: 0,
                output_tokens: 0,
                cache_hit_tokens: 0,
                credit: 0,
                by_realm: {},
                by_account: {}
            };
        }
        const day = this._dailyBuffer[monthKey][dayKey];
        const creditValue = Number(credit) || 0;
        const inTokens = inputTokens || 0;
        const outTokens = outputTokens || 0;
        const cacheTokens = Math.min(cacheHitTokens || 0, inTokens);
        day.api_calls++;
        day.input_tokens += inTokens;
        day.output_tokens += outTokens;
        day.cache_hit_tokens += cacheTokens;
        day.credit = (day.credit || 0) + creditValue;

        const realmKey = realm === 'cn' || realm === 'intl' ? realm : 'unknown';
        if (!day.by_realm) day.by_realm = {};
        if (!day.by_realm[realmKey]) {
            day.by_realm[realmKey] = {api_calls: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, credit: 0, by_model: {}};
        }
        const bucket = day.by_realm[realmKey];
        bucket.api_calls++;
        bucket.input_tokens += inTokens;
        bucket.output_tokens += outTokens;
        bucket.cache_hit_tokens += cacheTokens;
        bucket.credit = (bucket.credit || 0) + creditValue;

        const modelKey = String(model || '').trim() || 'unknown';
        if (!bucket.by_model) bucket.by_model = {};
        if (!bucket.by_model[modelKey]) {
            bucket.by_model[modelKey] = {api_calls: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, credit: 0};
        }
        const modelBucket = bucket.by_model[modelKey];
        modelBucket.api_calls++;
        modelBucket.input_tokens += inTokens;
        modelBucket.output_tokens += outTokens;
        modelBucket.cache_hit_tokens += cacheTokens;
        modelBucket.credit = (modelBucket.credit || 0) + creditValue;

        // 按账号分账（多账号下每号独立的 token / 额度归因）
        const accountKey = String(account || '').trim() || 'unknown';
        if (!day.by_account) day.by_account = {};
        if (!day.by_account[accountKey]) {
            day.by_account[accountKey] = {
                api_calls: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, credit: 0,
                by_realm: {}, by_model: {}
            };
        }
        const accountBucket = day.by_account[accountKey];
        accountBucket.api_calls++;
        accountBucket.input_tokens += inTokens;
        accountBucket.output_tokens += outTokens;
        accountBucket.cache_hit_tokens += cacheTokens;
        accountBucket.credit = (accountBucket.credit || 0) + creditValue;
        if (!accountBucket.by_realm) accountBucket.by_realm = {};
        if (!accountBucket.by_realm[realmKey]) {
            accountBucket.by_realm[realmKey] = {api_calls: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, credit: 0, by_model: {}};
        }
        const accountRealm = accountBucket.by_realm[realmKey];
        accountRealm.api_calls++;
        accountRealm.input_tokens += inTokens;
        accountRealm.output_tokens += outTokens;
        accountRealm.cache_hit_tokens += cacheTokens;
        accountRealm.credit = (accountRealm.credit || 0) + creditValue;
        if (!accountRealm.by_model) accountRealm.by_model = {};
        if (!accountRealm.by_model[modelKey]) {
            accountRealm.by_model[modelKey] = {api_calls: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, credit: 0};
        }
        const accountModel = accountRealm.by_model[modelKey];
        accountModel.api_calls++;
        accountModel.input_tokens += inTokens;
        accountModel.output_tokens += outTokens;
        accountModel.cache_hit_tokens += cacheTokens;
        accountModel.credit = (accountModel.credit || 0) + creditValue;

        // 国际站 deepseek-v4.1-flash：按「该账号首次使用开始 24h 窗口」累计总 token
        // （口径：输入 + 输出；输入里的缓存命中部分已含在 input_tokens 中，不再重复加）
        if (realmKey === 'intl' && modelKey === FLASH_WINDOW_MODEL) {
            this._recordFlashWindow(now.getTime(), inTokens + outTokens, accountKey);
        }

        // 国际站积分保护：按上游返回的实际消耗即时扣减本地余额账本
        if (realmKey === 'intl' && creditValue > 0) {
            try {
                const entry = this.tokenManager?.credentials?.find((e) => {
                    const fp = e?.filePath || '';
                    return String(fp).split(/[\\/]/).pop() === accountKey;
                });
                const userId = entry?.data?.user_id;
                if (userId) recordSpend(userId, creditValue);
            } catch (err) {
                logger.warn(`[CodeBuddy credits-guard] 扣减本地积分失败: ${err.message}`);
            }
        }

        this._dailyDirtyCount++;
        if (this._dailyDirtyCount >= this._DAILY_DIRTY_FLUSH_THRESHOLD) {
            this._flushDailyUsage();
        }
    }

    /**
     * 将内存中的 daily 增量合并写入文件
     */
    _flushDailyUsage() {
        if (this._dailyDirtyCount === 0) return;

        try {
            let dailyData = {};
            if (existsSync(this.dailyUsageFile)) {
                try { dailyData = JSON.parse(readFileSync(this.dailyUsageFile, 'utf8')); } catch {}
            }

            for (const [monthKey, monthData] of Object.entries(this._dailyBuffer)) {
                if (!dailyData[monthKey]) dailyData[monthKey] = {};
                for (const [dayKey, dayData] of Object.entries(monthData)) {
                    if (!dailyData[monthKey][dayKey]) {
                        dailyData[monthKey][dayKey] = {api_calls: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, credit: 0};
                    }
                    dailyData[monthKey][dayKey].api_calls += dayData.api_calls || 0;
                    dailyData[monthKey][dayKey].input_tokens += dayData.input_tokens || 0;
                    dailyData[monthKey][dayKey].output_tokens += dayData.output_tokens || 0;
                    dailyData[monthKey][dayKey].cache_hit_tokens += dayData.cache_hit_tokens || 0;
                    dailyData[monthKey][dayKey].credit = (dailyData[monthKey][dayKey].credit || 0) + (dayData.credit || 0);
                    // 分站明细同样增量合并；老数据没有 by_realm，保留原样（前端把缺站点的部分算作未知）
                    mergeRealmMap(dailyData[monthKey][dayKey], dayData.by_realm, 'by_realm');
                    // 按账号明细（多账号统计）
                    mergeAccountMap(dailyData[monthKey][dayKey], dayData.by_account);
                }
            }

            // Cleanup old months
            const now = new Date();
            const cutoff = new Date(now.getFullYear(), now.getMonth() - 3, 1);
            const cutoffKey = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}`;
            for (const key of Object.keys(dailyData)) {
                if (key < cutoffKey) delete dailyData[key];
            }

            writeJsonAtomic(this.dailyUsageFile, dailyData, {spaces: 2, backup: true});
            this._dailyBuffer = {};
            this._dailyDirtyCount = 0;
        } catch (err) {
            logger.error(`Failed to flush daily usage: ${err.message}`);
        }
    }

    /**
     * 获取当前 worker 的每日使用内存增量（供 /internal/stats/daily 端点使用）
     */
    getDailyUsageBuffer() {
        return this._dailyBuffer;
    }

    // ==================== Flash 24h Window ====================

    _readFlashWindowsFromDisk() {
        try {
            if (!existsSync(this.flashWindowFile)) return {};
            const data = JSON.parse(readFileSync(this.flashWindowFile, 'utf8'));
            if (!data || typeof data !== 'object') return {};
            if (data.windows && typeof data.windows === 'object') {
                const out = {};
                for (const [key, w] of Object.entries(data.windows)) {
                    if (w && typeof w === 'object' && typeof w.startAt === 'number') out[key] = w;
                }
                return out;
            }
            // 旧格式：单窗口对象（改造前没有账号维度），归到 default
            if (typeof data.startAt === 'number') return {[DEFAULT_FLASH_ACCOUNT]: data};
        } catch {}
        return {};
    }

    _loadFlashWindow() {
        this._flashWindows = this._readFlashWindowsFromDisk();
    }

    /**
     * 累计一次国际站 flash 调用到当前账号的 24h 窗口。
     *
     * 窗口是固定 24h（非滑动）：每个账号第一次使用开始计时，满 24 小时后下一条请求开启新窗。
     * 上游对 flash 的限流正是「首次使用后 24h 内总量约 5000 万 token」，多账号各自独立计。
     */
    _recordFlashWindow(nowMs, tokens, account = '') {
        const key = flashAccountKey(account);
        const used = Number(tokens) || 0;
        if (!this._flashWindows) this._flashWindows = {};
        let win = this._flashWindows[key];
        if (!win || !(win.startAt > 0) || nowMs >= win.startAt + FLASH_WINDOW_MS) {
            // 旧窗未落盘的增量先归属旧窗落盘，避免被新窗覆盖丢掉
            if (this._flashWindowDirty > 0) this._flushFlashWindow();
            // 别的 worker 可能已开窗：先读盘复用未过期的窗口，避免各自以 now 开窗互相顶掉
            const disk = this._readFlashWindowsFromDisk();
            const diskWin = disk[key];
            if (diskWin && diskWin.startAt > 0 && nowMs < diskWin.startAt + FLASH_WINDOW_MS) {
                win = diskWin;
                this._flashWindows[key] = win;
            } else {
                win = {startAt: nowMs, usedTokens: 0, limit: FLASH_WINDOW_LIMIT, calls: 0};
                this._flashWindows[key] = win;
            }
        }
        win.usedTokens = (win.usedTokens || 0) + used;
        win.calls = (win.calls || 0) + 1;
        win.limit = FLASH_WINDOW_LIMIT;
        win.updatedAt = nowMs;

        // 只把本次增量记进 pending；落盘时与磁盘同窗口的值相加，跨 worker 不丢也不重算
        if (!this._flashWindowsPending) this._flashWindowsPending = {};
        let pending = this._flashWindowsPending[key];
        if (!pending || pending.startAt !== win.startAt) {
            pending = {startAt: win.startAt, usedTokens: 0, calls: 0, updatedAt: nowMs};
            this._flashWindowsPending[key] = pending;
        }
        pending.usedTokens += used;
        pending.calls += 1;
        pending.updatedAt = nowMs;

        this._flashWindowDirty++;
        if (this._flashWindowDirty >= this._DAILY_DIRTY_FLUSH_THRESHOLD) {
            this._flushFlashWindow();
        }
    }

    _flushFlashWindow() {
        if (this._flashWindowDirty === 0) return;
        try {
            const disk = this._readFlashWindowsFromDisk();
            const merged = {...disk};
            const pendingMap = this._flashWindowsPending || {};
            for (const [key, pending] of Object.entries(pendingMap)) {
                if (!pending) continue;
                const diskWin = merged[key];
                let out;
                if (diskWin && diskWin.startAt === pending.startAt) {
                    out = {
                        startAt: diskWin.startAt,
                        usedTokens: (Number(diskWin.usedTokens) || 0) + pending.usedTokens,
                        limit: FLASH_WINDOW_LIMIT,
                        calls: (Number(diskWin.calls) || 0) + pending.calls,
                        updatedAt: Math.max(Number(diskWin.updatedAt) || 0, pending.updatedAt || 0)
                    };
                } else if (!diskWin || pending.startAt >= diskWin.startAt) {
                    // 磁盘是旧窗口或不存在：本次 pending 所属窗口胜出
                    out = {
                        startAt: pending.startAt,
                        usedTokens: pending.usedTokens,
                        limit: FLASH_WINDOW_LIMIT,
                        calls: pending.calls,
                        updatedAt: pending.updatedAt
                    };
                } else {
                    // 别的 worker 已开了更新的窗口：保留磁盘，丢弃本进程对旧窗口的增量
                    out = {...diskWin, limit: FLASH_WINDOW_LIMIT};
                }
                merged[key] = out;
            }
            // 内存里有、但这次没有 pending 的窗口原样带上
            for (const [key, win] of Object.entries(this._flashWindows || {})) {
                if (win && !merged[key]) merged[key] = win;
            }
            writeJsonAtomic(this.flashWindowFile, {version: 2, windows: merged}, {spaces: 2, backup: true});
            this._flashWindows = merged;
            this._flashWindowsPending = {};
            this._flashWindowDirty = 0;
        } catch (err) {
            logger.error(`Failed to flush flash window: ${err.message}`);
        }
    }

    _formatFlashWindow(win, nowMs) {
        if (!win || !(win.startAt > 0)) {
            return {startAt: null, resetAt: null, usedTokens: 0, limit: FLASH_WINDOW_LIMIT, calls: 0, expired: false};
        }
        const resetAt = win.startAt + FLASH_WINDOW_MS;
        if (nowMs >= resetAt) {
            return {startAt: null, resetAt: null, usedTokens: 0, limit: FLASH_WINDOW_LIMIT, calls: 0, expired: true};
        }
        return {
            startAt: win.startAt,
            resetAt,
            usedTokens: win.usedTokens || 0,
            limit: FLASH_WINDOW_LIMIT,
            calls: win.calls || 0,
            expired: false
        };
    }

    /**
     * 读取全部账号的 flash 24h 窗口（已过期按空窗返回，不修改文件）
     * @param {number} [nowMs]
     * @returns {Object} {accountKey: {startAt, resetAt, usedTokens, limit, calls, expired}}
     */
    _activeCredentialFilenames() {
        const list = this.tokenManager?.credentials;
        if (!Array.isArray(list) || list.length === 0) return null;
        return new Set(list.map((e) => String(e?.filePath || '').split(/[\\/]/).pop()).filter(Boolean));
    }

    getFlashWindows(nowMs = Date.now()) {
        this._flushFlashWindow();
        // 读盘取最新：其它 worker 可能刚把更大的累计值写进磁盘
        const disk = this._readFlashWindowsFromDisk();
        for (const [key, win] of Object.entries(disk)) {
            const cur = this._flashWindows[key];
            if (!cur || win.startAt >= cur.startAt) this._flashWindows[key] = win;
        }
        // 只输出仍存在的凭证对应的窗口：已删除账号的残留窗口不再出现在面板
        // （没有凭证时（单测/空实例）不按活跃凭证过滤，保留原语义）
        const active = this._activeCredentialFilenames();
        const out = {};
        for (const [key, win] of Object.entries(this._flashWindows || {})) {
            if (active && key !== DEFAULT_FLASH_ACCOUNT && !active.has(key)) continue;
            out[key] = this._formatFlashWindow(win, nowMs);
        }
        return out;
    }

    /**
     * 当前 flash 24h 窗口状态（已过期则按空窗返回，不修改文件）。
     * 不传 account 时返回 default 账号（兼容旧调用方与测试）。
     * @param {number} [nowMs]
     * @param {string} [account]
     */
    getFlashWindow(nowMs = Date.now(), account = '') {
        const key = flashAccountKey(account);
        const all = this.getFlashWindows(nowMs);
        return all[key] || this._formatFlashWindow(null, nowMs);
    }

    /**
     * 用历史每日数据重建 flash 窗口（文件缺失时兜底，按账号取当天 intl 的 flash 用量）。
     */
    rebuildFlashWindowFromDaily(month, dayKey, nowMs = Date.now()) {
        const daily = this.getDailyUsage(month);
        const dayData = daily[dayKey];
        if (!dayData) return this.getFlashWindow(nowMs);
        if (!this._flashWindows) this._flashWindows = {};
        if (!this._flashWindowsPending) this._flashWindowsPending = {};
        let rebuilt = false;
        const byAccount = dayData.by_account || {};
        for (const [accountKey, bucket] of Object.entries(byAccount)) {
            const flash = bucket?.by_realm?.intl?.by_model?.[FLASH_WINDOW_MODEL];
            if (!flash) continue;
            const tokens = (flash.input_tokens || 0) + (flash.output_tokens || 0);
            const key = flashAccountKey(accountKey);
            this._flashWindows[key] = {startAt: nowMs, usedTokens: tokens, limit: FLASH_WINDOW_LIMIT, calls: flash.api_calls || 0, updatedAt: nowMs};
            this._flashWindowsPending[key] = {startAt: nowMs, usedTokens: tokens, calls: flash.api_calls || 0, updatedAt: nowMs};
            rebuilt = true;
        }
        if (!rebuilt) {
            // 老数据（无 by_account）：按 default 兜底
            const flash = dayData?.by_realm?.intl?.by_model?.[FLASH_WINDOW_MODEL];
            if (!flash) return this.getFlashWindow(nowMs);
            const tokens = (flash.input_tokens || 0) + (flash.output_tokens || 0);
            this._flashWindows[DEFAULT_FLASH_ACCOUNT] = {startAt: nowMs, usedTokens: tokens, limit: FLASH_WINDOW_LIMIT, calls: flash.api_calls || 0, updatedAt: nowMs};
            this._flashWindowsPending[DEFAULT_FLASH_ACCOUNT] = {startAt: nowMs, usedTokens: tokens, calls: flash.api_calls || 0, updatedAt: nowMs};
        }
        this._flashWindowDirty++;
        this._flushFlashWindow();
        return this.getFlashWindow(nowMs);
    }

    getDailyUsage(month) {
        this._flushDailyUsage();
        if (!existsSync(this.dailyUsageFile)) return {};
        try {
            const dailyData = JSON.parse(readFileSync(this.dailyUsageFile, 'utf8'));
            if (month) return dailyData[month] || {};
            return dailyData;
        } catch {
            return {};
        }
    }

    // ==================== Upstream quota windows ====================

    /**
     * 把 quota-windows.json 的落盘结构归一成 v2 的 realm -> account -> model。
     *
     * v1 的 windows[realm] 直接是 model -> window（没有账号这一层），按 v2 的
     * realm -> account -> model 读会把模型名当成账号名，前端按凭证文件名查不到
     * 上游权威额度、只能退回本地估算。迁移时把这类窗口归到 default 账号，等该账号
     * 下次上报时再落到真实账号键下。
     *
     * @param {Object} data 落盘 JSON
     * @returns {Object} realm -> account -> model -> window
     */
    static _normalizeQuotaWindows(data) {
        if (!data || typeof data !== 'object' || !data.windows || typeof data.windows !== 'object') return {};
        if (Number(data.version) >= 2) return data.windows;
        const migrated = {};
        for (const [realmKey, bucket] of Object.entries(data.windows)) {
            if (!bucket || typeof bucket !== 'object') continue;
            migrated[realmKey] = {};
            for (const [key, win] of Object.entries(bucket)) {
                if (!win || typeof win !== 'object') continue;
                if (win.model && Number.isFinite(Number(win.percent))) {
                    migrated[realmKey][DEFAULT_FLASH_ACCOUNT] = migrated[realmKey][DEFAULT_FLASH_ACCOUNT] || {};
                    migrated[realmKey][DEFAULT_FLASH_ACCOUNT][win.model] = win;
                } else {
                    migrated[realmKey][key] = win;
                }
            }
        }
        return migrated;
    }

    _loadQuotaWindows() {
        if (!existsSync(this.quotaWindowsFile)) return;
        try {
            const data = JSON.parse(readFileSync(this.quotaWindowsFile, 'utf8'));
            this._quotaWindows = CredentialStore._normalizeQuotaWindows(data);
        } catch {}
    }

    _readQuotaWindowsFromDisk() {
        if (!existsSync(this.quotaWindowsFile)) return {};
        try {
            const data = JSON.parse(readFileSync(this.quotaWindowsFile, 'utf8'));
            return CredentialStore._normalizeQuotaWindows(data);
        } catch {
            return {};
        }
    }

    /**
     * 记录上游 usage.quota 回报的窗口（权威数据）。
     * 同 realm/model/account 以 updatedAt 更新者胜；过期窗口不写。
     *
     * 注意：quota 是「每个账号各自的」上游额度，多账号时必须按账号分开记，
     * 否则后一个账号的百分比会顶掉前一个账号的，展示就错了。
     *
     * @param {Object} params
     * @param {'cn'|'intl'|string} params.realm
     * @param {string} params.model
     * @param {number} params.percent 已用百分比 0~100（上游整数）
     * @param {number} params.resetAt 毫秒时间戳
     * @param {string[]} [params.sharedModels]
     * @param {string} [params.account] 凭证文件名（多账号分账）；缺省归 default
     * @param {number} [params.now]
     * @returns {boolean} 是否记录了
     */
    noteQuotaWindow({realm, model, percent, resetAt, sharedModels = [], account = '', now = Date.now()}) {
        if (!realm || !model) return false;
        const pct = Number(percent);
        const reset = Number(resetAt);
        if (!Number.isFinite(pct) || !Number.isFinite(reset) || reset <= now) return false;
        const realmKey = realm === 'cn' || realm === 'intl' ? realm : 'unknown';
        const modelKey = String(model).trim() || 'unknown';
        const accountKey = flashAccountKey(account);
        if (!this._quotaWindows[realmKey]) this._quotaWindows[realmKey] = {};
        if (!this._quotaWindows[realmKey][accountKey]) this._quotaWindows[realmKey][accountKey] = {};
        const existing = this._quotaWindows[realmKey][accountKey][modelKey];
        if (existing && existing.updatedAt > now) return false;
        this._quotaWindows[realmKey][accountKey][modelKey] = {
            model: modelKey,
            account: accountKey,
            percent: Math.max(0, Math.min(100, pct)),
            resetAt: reset,
            updatedAt: now,
            sharedModels: Array.isArray(sharedModels) ? sharedModels.map(String) : []
        };
        this._quotaWindowsDirty++;
        if (this._quotaWindowsDirty >= this._DAILY_DIRTY_FLUSH_THRESHOLD) {
            this._flushQuotaWindows();
        }
        return true;
    }

    _flushQuotaWindows(nowMs = Date.now()) {
        if (this._quotaWindowsDirty === 0) return;
        try {
            // 读盘合并：多进程各自写过窗口时，按 updatedAt 取新者，避免后写覆盖先写
            let merged = {};
            if (existsSync(this.quotaWindowsFile)) {
                try {
                    const disk = JSON.parse(readFileSync(this.quotaWindowsFile, 'utf8'));
                    merged = CredentialStore._normalizeQuotaWindows(disk);
                } catch {}
            }
            for (const [realmKey, accounts] of Object.entries(this._quotaWindows)) {
                if (!accounts || typeof accounts !== 'object') continue;
                if (!merged[realmKey]) merged[realmKey] = {};
                for (const [accountKey, models] of Object.entries(accounts)) {
                    if (!models || typeof models !== 'object') continue;
                    if (!merged[realmKey][accountKey]) merged[realmKey][accountKey] = {};
                    for (const [modelKey, win] of Object.entries(models)) {
                        if (!win || typeof win !== 'object') continue;
                        const prev = merged[realmKey][accountKey][modelKey];
                        if (!prev || (win.updatedAt || 0) >= (prev.updatedAt || 0)) {
                            merged[realmKey][accountKey][modelKey] = win;
                        }
                    }
                }
            }
            const now = nowMs;
            for (const [realmKey, accounts] of Object.entries(merged)) {
                if (!accounts || typeof accounts !== 'object') {
                    delete merged[realmKey];
                    continue;
                }
                for (const [accountKey, models] of Object.entries(accounts)) {
                    if (!models || typeof models !== 'object') {
                        delete merged[realmKey][accountKey];
                        continue;
                    }
                    for (const [modelKey, win] of Object.entries(models)) {
                        if (!win || !(win.resetAt > now)) delete merged[realmKey][accountKey][modelKey];
                    }
                    if (Object.keys(merged[realmKey][accountKey]).length === 0) delete merged[realmKey][accountKey];
                }
                if (Object.keys(merged[realmKey]).length === 0) delete merged[realmKey];
            }
            this._quotaWindows = merged;
            writeJsonAtomic(this.quotaWindowsFile, {version: 2, windows: merged}, {spaces: 2, backup: true});
            this._quotaWindowsDirty = 0;
        } catch (err) {
            logger.error(`Failed to flush quota windows: ${err.message}`);
        }
    }

    /**
     * 上游回报的 quota 窗口（权威数据），已剔除过期窗口。
     *
     * 返回按 realm → model → account 的平铺兼容视图（同一 model 多个账号时取最新更新的一个），
     * 另附 `byAccount[realm][account][model]` 给多账号界面逐个账号展示。
     *
     * @param {number} [nowMs]
     * @returns {Object} {intl: {model: {...}, byAccount: {account: {model: {...}}}}, ...}
     */
    getQuotaWindows(nowMs = Date.now()) {
        this._flushQuotaWindows(nowMs);
        const active = this._activeCredentialFilenames();
        const result = {};
        for (const [realmKey, accounts] of Object.entries(this._quotaWindows || {})) {
            if (!accounts || typeof accounts !== 'object') continue;
            for (const [accountKey, models] of Object.entries(accounts)) {
                if (!models || typeof models !== 'object') continue;
                if (active && !active.has(accountKey)) continue;
                for (const [modelKey, win] of Object.entries(models)) {
                    if (!win || !(win.resetAt > nowMs)) continue;
                    const entry = {
                        model: win.model || modelKey,
                        account: win.account || accountKey,
                        percent: win.percent,
                        resetAt: win.resetAt,
                        updatedAt: win.updatedAt,
                        sharedModels: win.sharedModels || []
                    };
                    if (!result[realmKey]) result[realmKey] = {};
                    if (!result[realmKey].byAccount) result[realmKey].byAccount = {};
                    if (!result[realmKey].byAccount[accountKey]) result[realmKey].byAccount[accountKey] = {};
                    result[realmKey].byAccount[accountKey][modelKey] = entry;
                    // 兼容视图：同 model 多账号时保留 updatedAt 最新的那个
                    const cur = result[realmKey][modelKey];
                    if (!cur || (entry.updatedAt || 0) >= (cur.updatedAt || 0)) {
                        result[realmKey][modelKey] = entry;
                    }
                }
            }
        }
        return result;
    }

    /**
     * 凭证被删除后清理该账号在内存/磁盘上的窗口残留（flash 24h 窗口与上游 quota 窗口）。
     * 仅删窗口状态，不动每日用量历史（历史统计保留）与其它账号的数据。
     * @param {string[]} filenames 被删除凭证的文件名
     * @returns {number} 清理的条目数
     */
    purgeAccountWindows(filenames) {
        const names = (Array.isArray(filenames) ? filenames : [filenames])
            .map((n) => String(n || '').split(/[\\/]/).pop().trim())
            .filter((n) => n && n !== DEFAULT_FLASH_ACCOUNT);
        if (names.length === 0) return 0;
        let removed = 0;
        // flash：先 flush 已有增量，再删磁盘与内存/未落盘 pending，再落盘
        this._flushFlashWindow();
        const disk = this._readFlashWindowsFromDisk();
        for (const name of names) {
            for (const bucket of [disk, this._flashWindows, this._flashWindowsPending]) {
                if (bucket && bucket[name]) {
                    delete bucket[name];
                    removed++;
                }
            }
        }
        if (removed > 0) {
            writeJsonAtomic(this.flashWindowFile, {version: 2, windows: disk}, {spaces: 2, backup: true});
            this._flashWindows = disk;
            this._flashWindowsPending = {};
            this._flashWindowDirty = 0;
        }
        // quota windows：flush 过期项后按账号删除
        this._flushQuotaWindows();
        const quotaDisk = this._readQuotaWindowsFromDisk();
        let quotaRemoved = 0;
        for (const accounts of Object.values(quotaDisk || {})) {
            if (!accounts || typeof accounts !== 'object') continue;
            for (const name of names) {
                if (accounts[name]) {
                    delete accounts[name];
                    quotaRemoved++;
                }
            }
        }
        for (const accounts of Object.values(this._quotaWindows || {})) {
            if (!accounts || typeof accounts !== 'object') continue;
            for (const name of names) {
                if (accounts[name]) {
                    delete accounts[name];
                    quotaRemoved++;
                }
            }
        }
        if (quotaRemoved > 0) {
            writeJsonAtomic(this.quotaWindowsFile, {version: 2, windows: quotaDisk}, {spaces: 2, backup: true});
            this._quotaWindowsDirty = 0;
            this._quotaWindows = quotaDisk;
        }
        return removed + quotaRemoved;
    }

    getAvailableMonths() {
        this._flushDailyUsage();
        if (!existsSync(this.dailyUsageFile)) return [];
        try {
            const dailyData = JSON.parse(readFileSync(this.dailyUsageFile, 'utf8'));
            return Object.keys(dailyData).sort().reverse().slice(0, 3);
        } catch {
            return [];
        }
    }

    // ==================== Multi-process Support ====================

    /**
     * 重新加载配置（多进程同步用）
     */
    reload() {
        this.tokenManager.reload();
    }
}

// Singleton
export const credentialStore = new CredentialStore();
