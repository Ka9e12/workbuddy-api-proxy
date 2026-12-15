/**
 * 定时任务治理策略（纯函数，无 IO）
 *
 * 5A：签到 / 成长日常属于非紧急的后台任务，需要避免「固定时刻全员同时撞上游」以及
 * 「上游 429 / 持续失败还按计划硬撞」。策略分四块：
 * - 确定性抖动：同任务、同账号、同日、同时段得到固定偏移，不随进程随机变化。
 * - 失败退避：单账号连续失败按指数退避，成功一次清零。
 * - 429 降频暂停：任务级 429 时暂停整个任务一段时间，连续 429 指数加长。
 * - 到期清理：prune 掉已经过期的暂停 / 退避条目，防止状态文件无限增长。
 */

/** 单账号失败退避：15 分钟起，每次翻倍，封顶 6 小时 */
export const ACCOUNT_BACKOFF_BASE_MS = 15 * 60 * 1000;
export const ACCOUNT_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;

/** 任务级 429 暂停：30 分钟起，连续 429 翻倍，封顶 6 小时 */
export const TASK_PAUSE_BASE_MS = 30 * 60 * 1000;
export const TASK_PAUSE_MAX_MS = 6 * 60 * 60 * 1000;

/** 账号级抖动默认上限（5 秒） */
export const DEFAULT_JITTER_MAX_MS = 5000;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * 32 位 FNV-1a。只用于抖动偏移，不承担安全用途。
 * @param {string} input
 * @returns {number} 无符号 32 位整数
 */
export function stableHash(input) {
    const str = String(input ?? '');
    let hash = FNV_OFFSET;
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, FNV_PRIME);
    }
    return hash >>> 0;
}

/**
 * 确定性抖动：相同 (task, scope, dateKey, hourKey) 永远得到相同偏移。
 * 用时间键而不是随机数，计划任务补跑时不会因为每次随机而漂移。
 *
 * @param {Object} params
 * @param {string} params.task - 'checkin' | 'growth'
 * @param {string} [params.scope] - 账号标识（userId 或文件名）
 * @param {string} params.dateKey - 本地日期 YYYY-MM-DD
 * @param {string|number} params.hourKey - 本地小时（0-23）
 * @param {number} [params.maxMs=DEFAULT_JITTER_MAX_MS]
 * @returns {number} 毫秒偏移，范围 [0, maxMs)
 */
export function jitterDelayMs({task, scope = '', dateKey = '', hourKey = '', maxMs = DEFAULT_JITTER_MAX_MS}) {
    const cap = Number(maxMs);
    const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 0;
    if (limit === 0) return 0;
    return stableHash(`${task}|${scope}|${dateKey}|${hourKey}`) % limit;
}

/**
 * 指数退避，封顶。attempt 从 1 开始。
 * @param {number} attempt
 * @param {number} baseMs
 * @param {number} maxMs
 * @returns {number}
 */
export function computeBackoffMs(attempt, baseMs, maxMs) {
    const n = Math.max(1, Math.floor(Number(attempt) || 1));
    const base = Math.max(0, Number(baseMs) || 0);
    const cap = Math.max(base, Number(maxMs) || base);
    const delay = base * 2 ** Math.min(n - 1, 30);
    return Math.min(delay, cap);
}

/**
 * 读取某账号的退避门控结果
 * @param {Object} policy - schedule-policy 状态
 * @param {string} kind - 'checkin' | 'growth'
 * @param {string} accountKey
 * @param {number} [now=Date.now()]
 * @returns {{allowed: boolean, waitMs: number, fails: number}}
 */
export function checkAccountGate(policy, kind, accountKey, now = Date.now()) {
    const rec = policy?.accounts?.[kind]?.[accountKey];
    if (!rec) return {allowed: true, waitMs: 0, fails: 0};
    const until = Number(rec.nextAt) || 0;
    if (until > now) return {allowed: false, waitMs: until - now, fails: Number(rec.fails) || 0};
    return {allowed: true, waitMs: 0, fails: Number(rec.fails) || 0};
}

/**
 * 记录账号执行结果（成功清零；非 429 失败按指数退避）
 *
 * @param {Object} policy - 会被原地修改
 * @param {string} kind
 * @param {string} accountKey
 * @param {{ok: boolean, status?: number, error?: string, now?: number}} outcome
 * @returns {Object} 规范化后的该账号记录（成功时为空对象）
 */
export function recordAccountOutcome(policy, kind, accountKey, outcome = {}) {
    if (!policy.accounts) policy.accounts = {};
    if (!policy.accounts[kind]) policy.accounts[kind] = {};
    const now = Number(outcome.now) || Date.now();
    const bucket = policy.accounts[kind];

    if (outcome.ok) {
        delete bucket[accountKey];
        return {};
    }

    const status = Number(outcome.status) || 0;
    // 429 属于上游限流，交给任务级降频处理，不叠加账号退避
    if (status === 429) return bucket[accountKey] || {};

    const prev = bucket[accountKey] || {};
    const fails = (Number(prev.fails) || 0) + 1;
    const delayMs = computeBackoffMs(fails, ACCOUNT_BACKOFF_BASE_MS, ACCOUNT_BACKOFF_MAX_MS);
    const rec = {
        fails,
        nextAt: now + delayMs,
        lastError: String(outcome.error || '').slice(0, 200),
        lastAt: now
    };
    bucket[accountKey] = rec;
    return rec;
}

/**
 * 任务级门控：429 降频窗口内直接跳过
 * @param {Object} policy
 * @param {string} kind
 * @param {number} [now=Date.now()]
 * @returns {{allowed: boolean, waitMs: number, pauseCount: number}}
 */
export function checkTaskGate(policy, kind, now = Date.now()) {
    const rec = policy?.tasks?.[kind];
    if (!rec) return {allowed: true, waitMs: 0, pauseCount: 0};
    const until = Number(rec.pausedUntil) || 0;
    if (until > now) return {allowed: false, waitMs: until - now, pauseCount: Number(rec.pauseCount) || 0};
    return {allowed: true, waitMs: 0, pauseCount: Number(rec.pauseCount) || 0};
}

/**
 * 记录任务级 429：暂停整个任务，连续 429 时长翻倍
 * @param {Object} policy
 * @param {string} kind
 * @param {number} [now=Date.now()]
 * @returns {{pausedUntil: number, pauseCount: number}}
 */
export function recordTaskRateLimit(policy, kind, now = Date.now()) {
    if (!policy.tasks) policy.tasks = {};
    const prev = policy.tasks[kind] || {};
    const pauseCount = (Number(prev.pauseCount) || 0) + 1;
    const delayMs = computeBackoffMs(pauseCount, TASK_PAUSE_BASE_MS, TASK_PAUSE_MAX_MS);
    const rec = {pausedUntil: now + delayMs, pauseCount, lastAt: now};
    policy.tasks[kind] = rec;
    return rec;
}

/**
 * 任务正常完成且未出现 429：清除暂停状态
 * @param {Object} policy
 * @param {string} kind
 */
export function clearTaskPause(policy, kind) {
    if (policy?.tasks && policy.tasks[kind]) delete policy.tasks[kind];
}

/**
 * 清理已过期的暂停 / 退避条目，返回是否有修改。
 * @param {Object} policy - 原地修改
 * @param {number} [now=Date.now()]
 * @returns {boolean} 是否发生了清理
 */
/** 账号失败记录保留多久后清理（避免状态文件无限增长；期间成功一次会立即清零） */
export const ACCOUNT_POLICY_STALE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 判断错误是否为上游限流（429）
 * @param {*} error
 * @returns {boolean}
 */
export function isRateLimitError(error) {
    if (!error) return false;
    return Number(error.status) === 429 || Number(error.code) === 429;
}

/**
 * 清理陈旧条目，返回是否有修改。
 * - 账号退避记录：仅当退避早已到期且最后一次失败超过 staleMs 才删除。
 *   过期条目不能立刻删，否则连续失败时 fails 计数会丢失、退避永远停在第一档。
 * - 任务暂停记录：保留（每个任务类型只有一条），由成功轮 clearTaskPause 清除；
 *   这样暂停到期后再次撞 429 才能把暂停时长继续翻倍。
 *
 * @param {Object} policy - 原地修改
 * @param {number} [now=Date.now()]
 * @param {{staleMs?: number}} [opts]
 * @returns {boolean} 是否发生了清理
 */
export function pruneExpired(policy, now = Date.now(), {staleMs = ACCOUNT_POLICY_STALE_MS} = {}) {
    if (!policy || typeof policy !== 'object') return false;
    let changed = false;
    const staleBefore = now - Math.max(0, Number(staleMs) || 0);

    if (policy.accounts) {
        for (const [kind, bucket] of Object.entries(policy.accounts)) {
            if (!bucket || typeof bucket !== 'object') {
                delete policy.accounts[kind];
                changed = true;
                continue;
            }
            for (const [accountKey, rec] of Object.entries(bucket)) {
                if (!rec || (Number(rec.nextAt) <= now && Number(rec.lastAt) <= staleBefore)) {
                    delete bucket[accountKey];
                    changed = true;
                }
            }
            if (Object.keys(bucket).length === 0) {
                delete policy.accounts[kind];
                changed = true;
            }
        }
        if (Object.keys(policy.accounts).length === 0) {
            delete policy.accounts;
            changed = true;
        }
    }

    return changed;
}

/**
 * 本地日期/小时键（计划任务抖动用）
 * @param {Date|number} [now]
 * @returns {{dateKey: string, hourKey: string}}
 */
export function localTimeKeys(now = Date.now()) {
    const d = now instanceof Date ? now : new Date(now);
    const pad = (n) => String(n).padStart(2, '0');
    return {
        dateKey: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        hourKey: pad(d.getHours())
    };
}
