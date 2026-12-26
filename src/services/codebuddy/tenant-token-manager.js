/**
 * 租户 Token 管理器
 * 管理指定租户目录下的凭证，按当前活跃号固定调度
 * @module services/codebuddy/tenant-token-manager
 */

import {readFileSync, existsSync, mkdirSync, readdirSync, unlinkSync} from 'fs';
import {join, basename} from 'path';
import logger from '../../utils/logger.js';
import {formatDuration} from '../../utils/helpers.js';
import {intEnv} from '../../utils/env.js';
import {DEFAULT_BASE_URL, getCodebuddyBaseUrl, BLOCKED_DOMAINS} from './config.js';
import {broadcast} from '../../utils/cluster-broadcaster.js';
import {writeJsonAtomic, readJsonWithFallback} from '../../utils/atomic-store.js';
import {isCredentialBlocked} from './credits-guard.js';
import {resolveProxyForCredential, describeProxyForLog, auditEgressIsolation} from './account-proxy.js';

class TenantTokenManager {
    /**
     * @param {string} tenantDir - 租户目录绝对路径
     * @param {Object} [options] - 配置选项
     */
    constructor(tenantDir, options = {}) {
        this.tenantDir = tenantDir;
        this.credsDir = join(tenantDir, 'credentials');
        this.stateFile = join(tenantDir, 'state.json');

        this.credentials = [];
        this.currentIndex = 0;
        this.disabledIndexes = [];

        // 冷却追踪：index → {expiry: 时间戳, reason: 冷却来源标签}
        // reason ∈ 'soft'(429) / 'balance'(402) / 'not_found'(404) / 'breaker'(连续5xx熔断)
        this.rateLimitedIndexes = new Map();

        // 模型级冷却：`${index}:${model}` → {expiry, resetAt, source}
        // 上游 code 6004 是"该模型用量超限"，不是账号整体被限；切模型立即可用
        // resetAt 为上游明确给出的重置墙钟（毫秒时间戳），无则回退到指数退避
        // source ∈ 'quota'(6004) / 'soft'(429) / null
        this.modelCooldowns = new Map();
        // 模型级软冷却连续次数：`${index}:${model}` → {count, firstAt, lastAt}
        this.modelSoftStreaks = new Map();

        // 连续失败计数：index → {count, firstAt, lastAt}（5xx 熔断用；成功或冷却过期清零）
        // 带时间戳是为了加"时间窗口"：窗口外的散点失败不该被凑成"连续 N 次"（否则几天前
        // 一次 502 会一直挂账、把可用账号误熔断，且阶梯只升不降）。
        this.failureStreaks = new Map();
        // 软冷却连续次数：index → {count, firstAt, lastAt}（429 指数退避用；与熔断计数独立）
        this.softStreaks = new Map();
        // 软降级：窗口内连续限流达阈值后临时排到队尾（不改变用户优先级顺序本身），
        // index → {until, strikes}。成功一次或窗口过期后自动回位。
        // 与 softStreaks 分开计数：softStreaks 会随冷却自然过期清零，
        // 那样"恢复后再撞墙"永远凑不够阈值，降级就永远不会触发。
        this.softDemoted = new Map();
        // 软降级判定窗口内的连续限流计数：index → {count, firstAt, lastAt}
        this.demotionStreaks = new Map();
        // 账号级风控限制（11140 / request illegal）：index → {reason, at}。
        // 这是硬禁用：重新登录无效，必须人工申诉并在面板重置；持久化时按文件名存。
        this.accountRestrictions = new Map();
        // 会话失效（401 经 refresh 求证明确 dead）连续计数：index → count。
        // 单次 dead 可能是上游轮换窗口的瞬时拒绝，连续累积到阈值才禁用，
        // 避免一次抖动直接掉一个可用号。持久化时按文件名存，增删凭证下标平移不受影响。
        this.sessionDeadFails = new Map();
        // 3) 兜底探测标记：本次选号是否走了全池冷却的兜底路径（用于不推进软冷却计数）
        this.lastPickWasFallback = false;

        // 凭证数据对象 → 索引（供路由层按请求精确定位凭证，替代全局单值 lastReturnedIndex）
        this.dataToIndex = new WeakMap();

        // 手动优先级顺序：凭证稳定 key 的有序数组（面板拖动排序产生）
        // 空数组 = 用户没设置过，按加载顺序取号。
        // 非空 = 严格优先级：当前活跃号不可用时，从上到下取第一个可用号。
        this.priorityOrder = [];

        // 连续失败判定窗口：窗口外的失败不计入"连续"（options 优先，其次环境变量，最后静态默认）
        this.breakerWindowMs =
            options.breakerWindowMs ?? intEnv('CODEBUDDY_BREAKER_WINDOW_MS', {default: TenantTokenManager.BREAKER_WINDOW, min: 0});
        this.softWindowMs =
            options.softWindowMs ?? intEnv('CODEBUDDY_SOFT_WINDOW_MS', {default: TenantTokenManager.SOFT_WINDOW, min: 0});
        // 软降级判定窗口：从最近一次限流起算，窗口内累计达阈值就降队尾；
        // 窗口过期自动回位（与冷却自然过期无关，所以不会被"恢复后再撞墙"绕开）
        this.demotionWindowMs =
            options.demotionWindowMs ?? intEnv('CODEBUDDY_DEMOTE_WINDOW_MS', {default: TenantTokenManager.DEMOTE_WINDOW, min: 0});

        // 上次返回的凭证索引（保留以兼容既有调用方）
        this.lastReturnedIndex = null;

        this.ensureDirExists();
        this.loadAllTokens();
        this.loadState();
        this.disableBlockedDomainCredentials();
    }

    /** 429 普通软冷却基数（10 分钟，连续触发指数退避） */
    static SOFT_RATE_BASE = 10 * 60 * 1000;
    /** 429 软冷却指数退避封顶（2 小时） */
    static SOFT_RATE_MAX = 2 * 60 * 60 * 1000;
    /** 404 固定短冷却（60 秒） */
    static NOT_FOUND_COOLDOWN = 60 * 1000;
    /** 连续 5xx 触发熔断的阈值 */
    static BREAKER_THRESHOLD = 3;
    /** 熔断"连续"判定窗口：窗口内的失败才累计（10 分钟） */
    static BREAKER_WINDOW = 10 * 60 * 1000;
    /** 429 软冷却"连续"判定窗口（30 分钟；429 是更高频的错误，窗口略宽） */
    static SOFT_WINDOW = 30 * 60 * 1000;
    /** 熔断指数退避基数（30 分钟） */
    static BREAKER_BASE = 30 * 60 * 1000;
    /** 熔断指数退避封顶（6 小时） */
    static BREAKER_MAX = 6 * 60 * 60 * 1000;
    /** 会话失效（refresh 反复明确拒绝）累计多少次后禁用凭证 */
    static SESSION_DEAD_THRESHOLD = 3;
    /** 软降级阈值：窗口内连续限流达多少次后临时排到队尾 */
    static DEMOTE_THRESHOLD = 2;
    /** 软降级判定/保持窗口：从最近一次限流起算，窗口过期后自动回位 */
    static DEMOTE_WINDOW = 30 * 60 * 1000;
    /** 模型级冷却默认时长（5 分钟） */
    static MODEL_COOLDOWN = 5 * 60 * 1000;
    /** 落盘长时冷却的最长有效期（7 天），超出视为脏数据丢弃 */
    static PERSISTED_COOLDOWN_MAX = 7 * 24 * 60 * 60 * 1000;

    /**
     * 确保凭证目录存在
     */
    ensureDirExists() {
        if (!existsSync(this.credsDir)) {
            try {
                mkdirSync(this.credsDir, {recursive: true});
                logger.debug(`Created tenant credentials directory: ${this.credsDir}`);
            } catch (error) {
                logger.error(`Failed to create credentials directory: ${error.message}`);
            }
        }
    }

    /**
     * 加载所有 token 文件
     */
    loadAllTokens() {
        const previousKey = this._credentialKey(this.currentIndex);
        this.credentials = [];

        logger.debug(`Loading tenant credentials from: ${this.credsDir}`);

        if (!existsSync(this.credsDir)) {
            logger.warn(`Credentials directory does not exist: ${this.credsDir}`);
            this.currentIndex = 0;
            return;
        }

        try {
            const files = readdirSync(this.credsDir);
            const tokenFiles = files.filter((f) => f.endsWith('.json') && f !== 'state.json');

            for (const file of tokenFiles) {
                try {
                    const filePath = join(this.credsDir, file);
                    const content = readFileSync(filePath, 'utf8');
                    const data = JSON.parse(content);

                    if (data.bearer_token) {
                        this.credentials.push({filePath, data});
                        logger.debug(`Loaded tenant credential: ${file}`);
                    } else {
                        logger.warn(`Skipping invalid credential file (missing bearer_token): ${file}`);
                    }
                } catch (error) {
                    logger.error(`Failed to load credential file ${file}: ${error.message}`);
                }
            }

            logger.debug(`Loaded ${this.credentials.length} tenant credentials`);
        } catch (error) {
            logger.error(`Failed to read credentials directory: ${error.message}`);
        }

        // 重建 凭证数据对象 → index 映射（供路由层精确定位）
        this.dataToIndex = new WeakMap();
        for (let i = 0; i < this.credentials.length; i++) {
            this.dataToIndex.set(this.credentials[i].data, i);
        }

        // 清理越界的状态（凭证增删导致下标变化后，避免残留"幽灵冷却"）
        for (const key of this.rateLimitedIndexes.keys()) {
            if (key >= this.credentials.length) {
                this.rateLimitedIndexes.delete(key);
            }
        }
        for (const key of this.modelCooldowns.keys()) {
            const idx = Number(String(key).split(':')[0]);
            if (!Number.isInteger(idx) || idx >= this.credentials.length) {
                this.modelCooldowns.delete(key);
            }
        }
        for (const key of this.failureStreaks.keys()) {
            if (key >= this.credentials.length) this.failureStreaks.delete(key);
        }
        for (const key of this.softStreaks.keys()) {
            if (key >= this.credentials.length) this.softStreaks.delete(key);
        }
        for (const key of this.sessionDeadFails.keys()) {
            if (key >= this.credentials.length) this.sessionDeadFails.delete(key);
        }
        for (const key of this.accountRestrictions.keys()) {
            if (key >= this.credentials.length) this.accountRestrictions.delete(key);
        }

        this._prunePriorityOrder();
        // 重新加载后沿用原当前活跃号（按文件名对应），避免增删/改单个账号把活跃号莫名重置到 0
        const restored = previousKey
            ? this.credentials.findIndex((c) => basename(c.filePath) === previousKey)
            : -1;
        this.currentIndex = restored >= 0 ? restored : 0;
    }

    /**
     * 凭证的稳定标识：文件名。
     *
     * 不能用下标——增删任意一个凭证都会让后面所有下标平移，用户排好的优先级会整片错位。
     * 同一账号重新认证时 addCredentialWithData 覆写的是同一个文件（文件名不变），
     * 所以文件名比 user_id 更适合当键（无 user_id 的凭证也有文件名）。 */
    _credentialKey(index) {
        const entry = this.credentials[index];
        return entry ? basename(entry.filePath) : null;
    }

    /**
     * 把「允许使用的凭证文件名」归一成 Set
     *
     * 传 null/undefined 表示不限（全部账号，含以后新增的），返回 null。
     * 其余情况（包括空数组）返回 Set —— 空数组是显式全禁，不能退化成不限。
     * @param {null|undefined|string[]|Set<string>} allowedFilenames
     * @returns {Set<string>|null}
     */
    _allowedSet(allowedFilenames) {
        if (allowedFilenames === null || allowedFilenames === undefined) return null;
        if (allowedFilenames instanceof Set) return allowedFilenames;
        if (!Array.isArray(allowedFilenames)) return null;
        return new Set(allowedFilenames.map(String));
    }

    /**
     * 该下标的凭证是否在作用域内
     * @param {number} index
     * @param {Set<string>|null} allowedSet - null 表示不限
     * @returns {boolean}
     */
    _isAllowed(index, allowedSet) {
        if (allowedSet === null) return true;
        const key = this._credentialKey(index);
        return key !== null && allowedSet.has(key);
    }

    /**
     * 上游站点标识（同一 baseUrl 视为同一站点）
     * @param {number} index
     * @returns {string}
     */
    _siteOf(index) {
        const entry = this.credentials[index];
        if (!entry) return '';
        const data = entry.data || {};
        return String(data.base_url || data.domain || '').trim().toLowerCase();
    }

    /**
     * 把 priorityOrder 收敛到当前真实存在的凭证，并去重。
     *
     * 顺序本身要保留（它就是用户意图），只丢掉已经不存在的条目；
     * 没进过 priorityOrder 的新凭证按加载顺序追加到末尾，
     * 这样新加的号不会因为"没排过队"而被永久忽略。
     */
    _prunePriorityOrder() {
        // 空数组 = 用户从未设置过优先级，按加载顺序取号；不能自动填满，
        // 否则"没设置"会被误判成"严格按文件名优先级"。
        if (this.priorityOrder.length === 0) return;

        const existing = new Set(
            this.credentials.map((c) => basename(c.filePath))
        );
        const seen = new Set();
        const kept = [];
        for (const key of this.priorityOrder) {
            if (!existing.has(key) || seen.has(key)) continue;
            seen.add(key);
            kept.push(key);
        }
        for (const key of existing) {
            if (!seen.has(key)) kept.push(key);
        }
        this.priorityOrder = kept;
    }

    /**
     * 设置手动优先级顺序（面板拖动排序）
     * @param {string[]} filenames - 按优先级从高到低排列的凭证文件名
     * @returns {boolean} 是否成功
     */
    setPriorityOrder(filenames) {
        if (!Array.isArray(filenames)) return false;
        const existing = new Set(this.credentials.map((c) => basename(c.filePath)));
        // 只接受已知文件名的子集，顺序照传入的走；其余保持丢弃
        const accepted = [];
        const seen = new Set();
        for (const raw of filenames) {
            const key = String(raw || '');
            if (!existing.has(key) || seen.has(key)) continue;
            seen.add(key);
            accepted.push(key);
        }
        if (accepted.length === 0) return false;

        // 没在列表里出现的凭证追加到末尾，避免"漏掉一个就再也用不上"
        for (const key of existing) {
            if (!seen.has(key)) accepted.push(key);
        }

        this.priorityOrder = accepted;
        // 排序就是用户重新表达的调度意图：下一次请求从新队首开始，
        // 不能等旧的当前活跃号不可用才切过去，否则拖了顺序却还在用旧号。
        this.currentIndex = this._firstAvailableInOrder(accepted);
        this.saveState();
        broadcast('codebuddy-state-changed').catch(() => {});
        logger.debug(`Priority order set: ${accepted.join(' > ')}`);
        return true;
    }

    /**
     * 按顺序（priorityOrder，空则加载顺序）找第一个可用的下标
     * 只用于把当前活跃号固定到该号，不修改顺序本身。
     * @param {string[]} [order] - 文件名顺序，默认用 this.priorityOrder
     * @returns {number} 下标；没有可用号时返回 0
     */
    _firstAvailableInOrder(order = this.priorityOrder) {
        const keys = Array.isArray(order) && order.length > 0
            ? order
            : this.credentials.map((c) => basename(c.filePath));
        for (const key of keys) {
            const idx = this.credentials.findIndex((c) => basename(c.filePath) === key);
            if (idx < 0) continue;
            if (this.disabledIndexes.includes(idx)) continue;
            if (this.isTokenExpired(this.credentials[idx].data)) continue;
            if (this.isRateLimited(idx)) continue;
            if (this.isAccountRestricted(idx)) continue;
            return idx;
        }
        return 0;
    }

    /**
     * 加载管理器状态
     */
    loadState() {
        try {
            if (existsSync(this.stateFile)) {
                const {data: state} = readJsonWithFallback(this.stateFile, null);
                if (!state || typeof state !== 'object') return;

                if (Array.isArray(state.disabledIndexes)) {
                    this.disabledIndexes = state.disabledIndexes.filter(
                        i => i >= 0 && i < this.credentials.length
                    );
                }

                if (Array.isArray(state.priorityOrder)) {
                    this.priorityOrder = state.priorityOrder.map(String);
                    this._prunePriorityOrder();
                }

                if (state.currentIndex !== undefined && state.currentIndex >= 0 && state.currentIndex < this.credentials.length) {
                    this.currentIndex = state.currentIndex;
                }

                // 会话失效计数按文件名恢复（下标会随凭证增删平移）
                if (state.sessionDeadFails && typeof state.sessionDeadFails === 'object') {
                    const nameToIndex = new Map(
                        this.credentials.map((c, i) => [basename(c.filePath), i])
                    );
                    for (const [filename, rawCount] of Object.entries(state.sessionDeadFails)) {
                        const count = Number(rawCount);
                        const idx = nameToIndex.get(filename);
                        if (idx !== undefined && Number.isFinite(count) && count > 0) {
                            this.sessionDeadFails.set(idx, count);
                        }
                    }
                }

                // 账号级风控限制按文件名恢复：重启后不能复活被 11140 封锁的账号
                if (state.accountRestrictions && typeof state.accountRestrictions === 'object') {
                    const nameToIndex = new Map(
                        this.credentials.map((c, i) => [basename(c.filePath), i])
                    );
                    for (const [filename, rec] of Object.entries(state.accountRestrictions)) {
                        const idx = nameToIndex.get(filename);
                        if (idx === undefined || !rec || typeof rec !== 'object') continue;
                        this.accountRestrictions.set(idx, {
                            reason: typeof rec.reason === 'string' ? rec.reason : 'account restricted',
                            at: Number.isFinite(rec.at) ? rec.at : Date.now()
                        });
                    }
                }

                // 长时冷却按文件名恢复：上游给了重置时刻的模型级 quota 锁、余额不足到次日 04:00。
                // 重启后不必再撞一次 6004/402 才重新上锁；429 软冷却与各类计数仍只留内存。
                if (state.cooldowns && typeof state.cooldowns === 'object') {
                    const now = Date.now();
                    const maxExpiry = now + TenantTokenManager.PERSISTED_COOLDOWN_MAX;
                    const nameToIndex = new Map(
                        this.credentials.map((c, i) => [basename(c.filePath), i])
                    );
                    for (const [filename, rec] of Object.entries(state.cooldowns)) {
                        const idx = nameToIndex.get(filename);
                        if (idx === undefined || !rec || typeof rec !== 'object') continue;
                        const acct = rec.account;
                        if (
                            acct &&
                            Number.isFinite(acct.expiry) &&
                            acct.expiry > now &&
                            acct.expiry <= maxExpiry
                        ) {
                            const existing = this.rateLimitedIndexes.get(idx);
                            if (!existing || existing.expiry < acct.expiry) {
                                this.rateLimitedIndexes.set(idx, {expiry: acct.expiry, reason: 'balance'});
                            }
                        }
                        if (rec.models && typeof rec.models === 'object') {
                            for (const [model, m] of Object.entries(rec.models)) {
                                if (!model || !m) continue;
                                if (!Number.isFinite(m.expiry) || m.expiry <= now || m.expiry > maxExpiry) continue;
                                const key = `${idx}:${model}`;
                                const existing = this.modelCooldowns.get(key);
                                if (!existing || this._modelCooldownExpiry(existing) < m.expiry) {
                                    this.modelCooldowns.set(key, {
                                        expiry: m.expiry,
                                        resetAt: Number.isFinite(m.resetAt) ? m.resetAt : null,
                                        source: 'quota'
                                    });
                                }
                            }
                        }
                    }
                }
            }
        } catch (error) {
            logger.warn(`Failed to load tenant manager state: ${error.message}`);
        }
    }

    /**
     * 保存管理器状态
     */
    saveState() {
        try {
            this.ensureDirExists();

            const sessionDeadFails = {};
            for (const [index, count] of this.sessionDeadFails) {
                const key = this._credentialKey(index);
                if (key && count > 0) sessionDeadFails[key] = count;
            }

            // 只落盘长时冷却：余额冷却（到次日 04:00）与上游给了重置时刻的模型级 quota 锁。
            // 每个凭证同一模型只存最新一条，过期条目在读取时丢弃。
            const cooldowns = {};
            const now = Date.now();
            for (const [index, rec] of this.rateLimitedIndexes) {
                if (rec?.reason !== 'balance' || !Number.isFinite(rec.expiry) || rec.expiry <= now) continue;
                const key = this._credentialKey(index);
                if (!key) continue;
                (cooldowns[key] ||= {}).account = {expiry: rec.expiry, reason: 'balance'};
            }
            for (const [mapKey, rec] of this.modelCooldowns) {
                const expiry = this._modelCooldownExpiry(rec);
                if (rec?.source !== 'quota' || !rec?.resetAt) continue;
                if (!Number.isFinite(expiry) || expiry <= now) continue;
                const sep = String(mapKey).indexOf(':');
                const index = Number(String(mapKey).slice(0, sep));
                const model = String(mapKey).slice(sep + 1);
                const key = this._credentialKey(index);
                if (!key || !model) continue;
                (cooldowns[key] ||= {}).models ??= {};
                cooldowns[key].models[model] = {expiry, resetAt: rec.resetAt, source: 'quota'};
            }

            const accountRestrictions = {};
            for (const [index, rec] of this.accountRestrictions) {
                const key = this._credentialKey(index);
                if (key && rec) accountRestrictions[key] = {reason: rec.reason || 'account restricted', at: rec.at || Date.now()};
            }

            const state = {
                currentIndex: this.currentIndex,
                disabledIndexes: this.disabledIndexes,
                priorityOrder: this.priorityOrder,
                sessionDeadFails,
                cooldowns,
                accountRestrictions,
                savedAt: Date.now()
            };

            writeJsonAtomic(this.stateFile, state, {spaces: 2, backup: true});
        } catch (error) {
            logger.error(`Failed to save tenant manager state: ${error.message}`);
        }
    }

    /**
     * 自动禁用包含已废弃域名的凭证，并切换到下一个可用凭证
     */
    disableBlockedDomainCredentials() {
        if (BLOCKED_DOMAINS.length === 0 || this.credentials.length === 0) return;

        let changed = false;
        for (let i = 0; i < this.credentials.length; i++) {
            const baseUrl = getCodebuddyBaseUrl(this.credentials[i].data.base_url);
            try {
                const host = new URL(baseUrl).host;
                if (BLOCKED_DOMAINS.includes(host) && !this.disabledIndexes.includes(i)) {
                    this.disabledIndexes.push(i);
                    logger.debug(`Auto-disabled credential #${i} (blocked domain: ${host}): ${basename(this.credentials[i].filePath)}`);
                    changed = true;
                }
            } catch {
                // 忽略无效 URL
            }
        }

        if (changed) {
            // 当前凭证被禁用时，按优先级顺序切换到下一个可用凭证
            if (this.disabledIndexes.includes(this.currentIndex)) {
                this.currentIndex = this._firstAvailableInOrder();
            }
            this.saveState();
        }
    }

    /**
     * 检查 token 是否过期
     * @param {Object} credentialData
     * @returns {boolean}
     */
    isTokenExpired(credentialData) {
        const createdAt = credentialData.created_at;
        const expiresIn = credentialData.expires_in;

        if (!createdAt || !expiresIn) {
            return false;
        }

        const currentTime = Math.floor(Date.now() / 1000);
        const expiryTime = createdAt + expiresIn;
        const bufferTime = 300;

        const isExpired = currentTime >= expiryTime - bufferTime;

        if (isExpired) {
            const userId = credentialData.user_id || 'unknown';
            logger.warn(`Token for user ${userId} is expired or will expire soon`);
        }

        return isExpired;
    }

    /**
     * 获取下一个可用的凭证
     * 调度规则：当前活跃号只要可用就一直用它；不可用（冷却/禁用/过期/模型冷却/
     * 不在白名单/被重试排除）时才按手动优先级顺序（空则加载顺序）顺延到下一个
     * 可用号并固定下来。即使更靠前的号恢复，也不自动切回。
     * 被禁用的凭证跳过；处于冷却的凭证临时跳过
     * @param {Object} [opts]
     * @param {string} [opts.model] - 当前请求模型（用于模型级冷却判定）
     * @param {null|string[]} [opts.allowedFilenames] - 只在这个文件名白名单里选号；
     *        null/省略 = 不限。空数组 = 显式全禁（返回 null，绝不回落到白名单外）
     * @param {number[]} [opts.excludeIndexes] - 本次请求已经失败过的账号，重试时排除
     * @param {boolean} [opts.preferDifferentSite] - 优先挑上游站点与 excludeIndexes 不同的账号
     *        （跨站点重试的价值远大于同站点换号：国际站的 WAF 拦不到国内站）
     * @returns {Object|null}
     */
    getNextCredential(opts = {}) {
        const {
            model,
            allowedFilenames,
            excludeIndexes,
            preferDifferentSite
        } = opts;
        if (this.credentials.length === 0) {
            return null;
        }

        // 惰性清理过期标记
        this._cleanupRateLimited();
        // 作用域过滤必须发生在候选构建阶段，而不是事后 filter：
        // 后面的当前活跃号判断 / 顺序顺延全都依赖这份候选集。
        const allowedSet = this._allowedSet(allowedFilenames);

        // 重试时排除刚失败过的账号。全部被排除则忽略排除名单（宁可重复试，
        // 也不要在还有可用号的情况下返回 null）。
        const excludeSet = Array.isArray(excludeIndexes) && excludeIndexes.length > 0
            ? new Set(excludeIndexes.filter((i) => Number.isInteger(i) && i >= 0))
            : null;

        const collect = (set) => {
            const out = [];
            for (let i = 0; i < this.credentials.length; i++) {
                if (set && set.has(i)) continue;
                if (!this._isAllowed(i, allowedSet)) continue;
                if (this.disabledIndexes.includes(i)) continue;
                if (this.isRateLimited(i)) continue;
                if (this.isAccountRestricted(i)) continue;
                // 模型级冷却：仅当请求指定模型且该模型对被冷却时跳过
                if (model && this.isModelCooled(i, model)) continue;
                // 国际站积分保护：余额 ≤ 阈值时跳过该账号的计费模型
                if (isCredentialBlocked(this.credentials[i].data, model)) continue;
                if (!this.isTokenExpired(this.credentials[i].data)) {
                    out.push({index: i, credential: this.credentials[i]});
                }
            }
            return out;
        };

        let validCredentials = collect(excludeSet);
        if (validCredentials.length === 0 && excludeSet) {
            logger.debug('所有候选都被重试排除名单滤掉了，忽略排除名单再选一次');
            validCredentials = collect(null);
        }

        // 跨站点优先：把与已失败账号不同站点的候选提到前面。
        // 同一站点内部换号解决不了 11128/6021 这类渠道级问题，换站点才有意义。
        if (preferDifferentSite && validCredentials.length > 1 && excludeSet) {
            const failedSites = new Set(
                Array.from(excludeSet)
                    .filter((i) => i < this.credentials.length)
                    .map((i) => this._siteOf(i))
            );
            if (failedSites.size > 0) {
                const preferred = validCredentials.filter((vc) => !failedSites.has(this._siteOf(vc.index)));
                if (preferred.length > 0) {
                    validCredentials = preferred;
                }
            }
        }

        // 0) 每次选号先重置兜底标记（下面各正常分支覆盖为 false，兜底分支置 true）
        this.lastPickWasFallback = false;

        if (validCredentials.length === 0) {
            // 所有凭证都在冷却：兜底选"最早到期"的那个临时代班（不打穿长冷却）
            // 纪律：不得清空冷却标记、不得推进任何计数（否则重试本身把账号越推越冷）
            // 兜底同样受作用域约束 —— 这是第二条越权通道，白名单里没有可用号时必须返回 null。
            const fallback = this._selectFallback(model, allowedSet);
            if (fallback) return fallback;
            logger.error('No valid (non-expired) credentials available');
            this.lastReturnedIndex = null;
            return null;
        }

        // 1) 当前活跃号仍可用：一直用它，不轮转，也不因为更靠前的号恢复而切回
        if (this.isSoftDemoted(this.currentIndex)) {
            const nextIndex = this._pickFromOrder(validCredentials);
            if (nextIndex !== this.currentIndex) {
                this.currentIndex = nextIndex;
                this.lastReturnedIndex = nextIndex;
                return this.credentials[nextIndex].data;
            }
        }
        const current = validCredentials.find((vc) => vc.index === this.currentIndex);
        if (current) {
            this.lastReturnedIndex = current.index;
            return this.credentials[current.index].data;
        }

        // 2) 当前号不可用：按手动优先级（空则加载顺序）顺延到下一个可用号并固定
        const pickedIndex = this._pickFromOrder(validCredentials);
        this.currentIndex = pickedIndex;
        this.lastReturnedIndex = pickedIndex;
        return this.credentials[pickedIndex].data;
    }

    /**
     * 按顺序（priorityOrder，空则加载顺序）取第一个可用的下标
     * @param {Array<{index:number}>} validCredentials - 已过滤掉冷却/禁用/过期的候选
     * @returns {number}
     */
    _pickFromOrder(validCredentials) {
        const valid = new Set(validCredentials.map((vc) => vc.index));
        const keys = this.priorityOrder.length > 0
            ? this.priorityOrder
            : this.credentials.map((c) => basename(c.filePath));
        const ordered = [];
        for (const key of keys) {
            const idx = this.credentials.findIndex((c) => basename(c.filePath) === key);
            if (idx >= 0 && valid.has(idx)) ordered.push(idx);
        }
        if (ordered.length === 0) return validCredentials[0].index;
        // 软降级：被降级的号临时排到有效队列末尾，但不改用户设定的 priorityOrder 本身，
        // 成功一次或降级窗口过期后自然回到原位。
        const normal = ordered.filter((idx) => !this.isSoftDemoted(idx));
        const demoted = ordered.filter((idx) => this.isSoftDemoted(idx));
        const queue = normal.length > 0 ? [...normal, ...demoted] : ordered;
        return queue[0];
    }

    /**
     * 兜底选择（全池冷却时）：按最早的冷却到期时间挑一个，且不推进任何计数
     * @param {string} [model]
     * @param {Set<string>|null} [allowedSet] - 作用域；null 表示不限
     * @returns {Object|null}
     */
    _selectFallback(model, allowedSet = null) {
        let bestIndex = -1;
        let bestExpiry = Infinity;
        for (let i = 0; i < this.credentials.length; i++) {
            if (!this._isAllowed(i, allowedSet)) continue;
            if (this.disabledIndexes.includes(i)) continue;
            if (this.isTokenExpired(this.credentials[i].data)) continue;
            if (this.isAccountRestricted(i)) continue;
            if (model && this.isModelCooled(i, model)) continue;
            if (isCredentialBlocked(this.credentials[i].data, model)) continue;
            const rec = this.rateLimitedIndexes.get(i);
            const expiry = rec ? rec.expiry : 0;
            if (expiry < bestExpiry) {
                bestExpiry = expiry;
                bestIndex = i;
            }
        }
        if (bestIndex < 0) {
            logger.error('No credential available even after fallback');
            this.lastReturnedIndex = null;
            return null;
        }
        logger.warn(`Fallback pick: credential #${bestIndex} (earliest cooldown expiry)`);
        this.lastReturnedIndex = bestIndex;
        // 标记本次走了兜底路径：调用方据此不推进软冷却连续计数
        this.lastPickWasFallback = true;
        return this.credentials[bestIndex].data;
    }

    /**
     * 按凭证数据对象查索引（供路由层精确归因）
     * @param {Object} credentialData
     * @returns {number} 索引，未找到返回 -1
     */
    indexOfCredential(credentialData) {
        if (!credentialData) return -1;
        const idx = this.dataToIndex.get(credentialData);
        return idx === undefined ? -1 : idx;
    }

    /**
     * 只读获取一个当前可用凭证（不改变当前活跃号）
     * 用于模型列表等非聊天查询，避免其副作用干扰调度
     * @param {Object} [opts]
     * @param {null|string[]} [opts.allowedFilenames] - 作用域白名单；null/省略 = 不限
     * @returns {Object|null}
     */
    peekCredential(opts = {}) {
        if (this.credentials.length === 0) return null;
        this._cleanupRateLimited();
        // 两个分支都必须受作用域约束：任一处漏判都会让受限 Key 的模型列表
        // 拿到白名单外账号所属站点的模型。
        const allowedSet = this._allowedSet(opts.allowedFilenames);
        // 优先当前活跃号
        if (
            this.currentIndex >= 0 &&
            this.currentIndex < this.credentials.length &&
            this._isAllowed(this.currentIndex, allowedSet) &&
            !this.disabledIndexes.includes(this.currentIndex) &&
            !this.isRateLimited(this.currentIndex) &&
            !this.isAccountRestricted(this.currentIndex) &&
            !this.isTokenExpired(this.credentials[this.currentIndex].data)
        ) {
            return this.credentials[this.currentIndex].data;
        }
        // 其次按顺序第一个可用者（priorityOrder，空则加载顺序）
        const keys = this.priorityOrder.length > 0
            ? this.priorityOrder
            : this.credentials.map((c) => basename(c.filePath));
        for (const key of keys) {
            const i = this.credentials.findIndex((c) => basename(c.filePath) === key);
            if (i < 0) continue;
            if (
                this._isAllowed(i, allowedSet) &&
                !this.disabledIndexes.includes(i) &&
                !this.isRateLimited(i) &&
                !this.isAccountRestricted(i) &&
                !this.isTokenExpired(this.credentials[i].data)
            ) {
                return this.credentials[i].data;
            }
        }
        return null;
    }

    /**
     * 惰性清理过期的冷却标记
     * 在每次 getNextCredential 时顺便执行，不依赖定时器
     */
    _cleanupRateLimited() {
        const now = Date.now();
        for (const [index, rec] of this.rateLimitedIndexes) {
            if (now >= rec.expiry) {
                this.rateLimitedIndexes.delete(index);
                // 冷却自然过期：连续失败/软冷却计数归零（"兜底探测不推进计数"的反面——正常恢复也清零）
                this.failureStreaks.delete(index);
                this.softStreaks.delete(index);
                logger.debug(`Cooldown expired for credential #${index} (${rec.reason})`);
            }
        }
        // 惰性清理过期的软降级（不随冷却过期清，独立窗口）
        for (const [index, rec] of this.softDemoted) {
            if (now >= rec.until) {
                this.softDemoted.delete(index);
                this.demotionStreaks.delete(index);
            }
        }
        // 清理过期的模型级冷却
        for (const [key, rec] of this.modelCooldowns) {
            if (now >= this._modelCooldownExpiry(rec)) {
                this.modelCooldowns.delete(key);
                this.modelSoftStreaks.delete(key);
            }
        }
    }

    /**
     * 取模型级冷却记录的到期时间，兼容旧版 number 值
     * @param {number|{expiry:number}} rec
     * @returns {number}
     */
    _modelCooldownExpiry(rec) {
        if (typeof rec === 'number') return rec;
        return Number(rec?.expiry) || 0;
    }

    /**
     * 平移冷却相关索引（凭证数组增删后调用）
     * 移除等于 removedIndex 的键，大于 removedIndex 的键减一，与 disabledIndexes 的平移保持一致
     * @param {number} removedIndex - 被删除的凭证索引
     */
    _shiftRateLimitedIndexes(removedIndex) {
        if (this.rateLimitedIndexes.size > 0) {
            const shifted = new Map();
            for (const [key, rec] of this.rateLimitedIndexes) {
                if (key === removedIndex) continue;
                shifted.set(key > removedIndex ? key - 1 : key, rec);
            }
            this.rateLimitedIndexes = shifted;
        }

        // 模型级冷却：键形如 `${index}:${model}`
        if (this.modelCooldowns.size > 0) {
            const shiftedModel = new Map();
            for (const [key, rec] of this.modelCooldowns) {
                const sep = String(key).indexOf(':');
                const idx = Number(String(key).slice(0, sep));
                const model = String(key).slice(sep + 1);
                if (idx === removedIndex) continue;
                shiftedModel.set(`${idx > removedIndex ? idx - 1 : idx}:${model}`, rec);
            }
            this.modelCooldowns = shiftedModel;
        }

        if (this.modelSoftStreaks.size > 0) {
            const shiftedModelStreaks = new Map();
            for (const [key, rec] of this.modelSoftStreaks) {
                const sep = String(key).indexOf(':');
                const idx = Number(String(key).slice(0, sep));
                const model = String(key).slice(sep + 1);
                if (idx === removedIndex) continue;
                shiftedModelStreaks.set(`${idx > removedIndex ? idx - 1 : idx}:${model}`, rec);
            }
            this.modelSoftStreaks = shiftedModelStreaks;
        }

        for (const map of [this.failureStreaks, this.softStreaks, this.demotionStreaks, this.softDemoted]) {
            if (map.size === 0) continue;
            const shifted = new Map();
            for (const [key, val] of map) {
                if (key === removedIndex) continue;
                shifted.set(key > removedIndex ? key - 1 : key, val);
            }
            // 泛型平移：只依赖 key，值结构（number → {count, firstAt, lastAt} / {until, strikes}）变化不影响
            if (map === this.failureStreaks) this.failureStreaks = shifted;
            else if (map === this.softStreaks) this.softStreaks = shifted;
            else if (map === this.demotionStreaks) this.demotionStreaks = shifted;
            else this.softDemoted = shifted;
        }

        if (this.sessionDeadFails.size > 0) {
            const shifted = new Map();
            for (const [key, val] of this.sessionDeadFails) {
                if (key === removedIndex) continue;
                shifted.set(key > removedIndex ? key - 1 : key, val);
            }
            this.sessionDeadFails = shifted;
        }

        if (this.accountRestrictions.size > 0) {
            const shifted = new Map();
            for (const [key, val] of this.accountRestrictions) {
                if (key === removedIndex) continue;
                shifted.set(key > removedIndex ? key - 1 : key, val);
            }
            this.accountRestrictions = shifted;
        }
    }

    /**
     * 该凭证是否被账号级风控限制（11140）
     * @param {number} index
     * @returns {boolean}
     */
    isAccountRestricted(index) {
        return this.accountRestrictions.has(index);
    }

    /**
     * 标记账号级风控限制（11140 / request illegal）：硬禁用，需人工申诉后重置。
     * 幂等；写入后若当前活跃号正是它，则顺延到下一个可用号并持久化。
     * @param {number} index
     * @param {string} [reason]
     * @returns {boolean} 是否生效
     */
    markAccountRestricted(index, reason = 'account restricted') {
        if (!Number.isInteger(index) || index < 0 || index >= this.credentials.length) return false;
        const already = this.accountRestrictions.get(index);
        if (already) return false;
        this.accountRestrictions.set(index, {reason: String(reason).slice(0, 300), at: Date.now()});
        if (this.currentIndex === index) {
            this.currentIndex = this._firstAvailableInOrder();
        }
        this.saveState();
        const filename = basename(this.credentials[index].filePath);
        logger.warn(`Credential #${index} (${filename}) 被上游风控限制（11140），已硬禁用: ${reason}`);
        return true;
    }

    /**
     * 手动解除账号级风控限制（申诉成功后由面板/接口调用）
     * @param {number} index
     * @returns {boolean}
     */
    clearAccountRestriction(index) {
        if (!Number.isInteger(index)) return false;
        if (!this.accountRestrictions.delete(index)) return false;
        this.saveState();
        return true;
    }

    /**
     * 标记凭证冷却
     * 多机制取更长者、不叠加：同一 index 重复标记时只在更晚到期时覆盖
     * @param {number} index - 凭证索引
     * @param {number} durationMs - 冷却时长（毫秒）
     * @param {string} [reason='soft'] - 冷却来源标签
     */
    markRateLimited(index, durationMs, reason = 'soft') {
        if (!Number.isInteger(index) || index < 0 || index >= this.credentials.length) return;
        const duration = durationMs || TenantTokenManager.SOFT_RATE_BASE;
        const expiry = Date.now() + duration;
        const existing = this.rateLimitedIndexes.get(index);
        if (existing && existing.expiry >= expiry) {
            // 已有更长的冷却，保留（多机制取更长者）
            return;
        }
        this.rateLimitedIndexes.set(index, {expiry, reason});
        if (reason === 'balance') this.saveState();
        const filename = basename(this.credentials[index].filePath);
        logger.warn(
            `Credential #${index} (${filename}) 冷却 ${Math.round(duration / 1000)}s [${reason}]`
        );
    }

    /**
     * 标记模型级冷却（上游 code 6004：该模型用量超限，账号整体仍可用）
     * 若上游给了明确的重置时刻（resetAt）则对齐墙钟，不做指数叠加；
     * 否则按 durationMs（默认 MODEL_COOLDOWN）冷却。
     * @param {number} index - 凭证索引
     * @param {string} model - 模型名
     * @param {number} [durationMs] - 冷却时长，默认 5 分钟
     * @param {Object} [opts]
     * @param {number} [opts.resetAt] - 上游重置时刻（毫秒时间戳），优先级高于 durationMs
     * @param {string} [opts.source] - 冷却来源标签（quota/soft）
     */
    markModelCooldown(index, model, durationMs, {resetAt = 0, source = 'quota'} = {}) {
        if (!model || !Number.isInteger(index) || index < 0 || index >= this.credentials.length) return 0;
        const now = Date.now();
        const aligned = Number(resetAt) > now ? Number(resetAt) : 0;
        // 墙钟对齐时不再叠加基础时长：上游说几点恢复就是几点
        const expiry = aligned || now + (durationMs || TenantTokenManager.MODEL_COOLDOWN);
        const key = `${index}:${model}`;
        const existing = this.modelCooldowns.get(key);
        const existingExpiry = existing ? this._modelCooldownExpiry(existing) : 0;
        if (existingExpiry >= expiry) return existingExpiry - now;
        this.modelCooldowns.set(key, {expiry, resetAt: aligned || null, source});
        if (source === 'quota' && aligned) this.saveState();
        const filename = basename(this.credentials[index].filePath);
        const how = aligned ? `对齐上游重置时刻 ${new Date(aligned).toISOString()}` : `${Math.round((expiry - now) / 1000)}s`;
        logger.warn(`Credential #${index} (${filename}) 模型 ${model} 冷却 ${how}`);
        return expiry - now;
    }

    /**
     * 解除单个模型的冷却（探测确认该模型已可用时用）
     * quota 锁会落盘，解除后必须同步写盘，否则重启会复活。
     * @param {number} index - 凭证索引
     * @param {string} model - 模型名
     * @returns {boolean} 是否清掉了一条记录
     */
    clearModelCooldown(index, model) {
        if (!model || !Number.isInteger(index)) return false;
        const key = `${index}:${model}`;
        const rec = this.modelCooldowns.get(key);
        if (!rec) return false;
        this.modelCooldowns.delete(key);
        this.modelSoftStreaks.delete(key);
        if (rec.source === 'quota') this.saveState();
        return true;
    }

    /**
     * 记录一次模型级 429 软冷却（不污染账号其它模型）
     * 有上游重置时刻则对齐墙钟；否则按连续次数指数退避并封顶 SOFT_RATE_MAX。
     * 处于模型冷却中的兜底探测（fromFallback）不推进连续计数。
     * @param {number} index
     * @param {string} model
     * @param {Object} [opts]
     * @param {number} [opts.resetAt] - 上游重置时刻（毫秒时间戳）
     * @param {boolean} [opts.fromFallback=false]
     * @returns {number} 本次冷却时长（毫秒）
     */
    noteModelSoftRateLimit(index, model, {resetAt = 0, fromFallback = false} = {}) {
        if (!model || !Number.isInteger(index) || index < 0 || index >= this.credentials.length) return 0;
        const now = Date.now();
        const aligned = Number(resetAt) > now ? Number(resetAt) : 0;
        if (aligned) {
            // 上游给了墙钟：直接对齐，不叠加退避
            this.markModelCooldown(index, model, aligned - now, {resetAt: aligned, source: 'soft'});
            this.noteSoftDemotion(index, fromFallback);
            return aligned - now;
        }
        const key = `${index}:${model}`;
        const streak = fromFallback
            ? 1
            : this._bumpStreak(this.modelSoftStreaks, key, this.softWindowMs).count;
        const duration = Math.min(
            TenantTokenManager.SOFT_RATE_BASE * 2 ** (streak - 1),
            TenantTokenManager.SOFT_RATE_MAX
        );
        this.markModelCooldown(index, model, duration, {source: 'soft'});
        this.noteSoftDemotion(index, fromFallback);
        return duration;
    }

    /**
     * 检查凭证的某模型是否处于冷却期
     * @param {number} index
     * @param {string} [model] - 不传则只检查账号级冷却
     * @returns {boolean}
     */
    isModelCooled(index, model) {
        if (!model) return false;
        const key = `${index}:${model}`;
        const rec = this.modelCooldowns.get(key);
        if (!rec) return false;
        const expiry = this._modelCooldownExpiry(rec);
        if (Date.now() >= expiry) {
            this.modelCooldowns.delete(key);
            this.modelSoftStreaks.delete(key);
            return false;
        }
        return true;
    }

    /**
     * 检查凭证是否处于冷却期
     * @param {number} index - 凭证索引
     * @returns {boolean}
     */
    isRateLimited(index) {
        const rec = this.rateLimitedIndexes.get(index);
        if (!rec) return false;
        if (Date.now() >= rec.expiry) {
            this.rateLimitedIndexes.delete(index);
            this.failureStreaks.delete(index);
            this.softStreaks.delete(index);
            return false;
        }
        return true;
    }

    /**
     * 获取凭证的冷却剩余与来源（供管理面板展示）
     * @param {number} index
     * @returns {{limited: boolean, remainingMs: number, reason: string|null}}
     */
    getRateLimitInfo(index) {
        if (!this.isRateLimited(index)) return {limited: false, remainingMs: 0, reason: null};
        const rec = this.rateLimitedIndexes.get(index);
        return {limited: true, remainingMs: Math.max(0, rec.expiry - Date.now()), reason: rec.reason};
    }

    /**
     * 在时间窗口内累计连续失败次数
     * 窗口外的旧记录从 1 重新计数——避免"几天前一次 + 昨天一次 + 刚才一次"被凑成连续 N 次
     * @param {Map} map - failureStreaks 或 softStreaks
     * @param {number} index
     * @param {number} windowMs - 判定窗口（毫秒）
     * @returns {{count: number, firstAt: number, lastAt: number}} 累计后的记录
     */
    _bumpStreak(map, index, windowMs) {
        const now = Date.now();
        const rec = map.get(index);
        const next = (!rec || now - rec.firstAt > windowMs)
            ? {count: 1, firstAt: now, lastAt: now}
            : {count: rec.count + 1, firstAt: rec.firstAt, lastAt: now};
        map.set(index, next);
        return next;
    }

    /**
     * 记录一次熔断计数（连续 5xx），达阈值则熔断
     * 幂等纪律：正常成功或冷却自然过期时清零；"兜底探测"不得调用本方法
     * @param {number} index
     * @returns {boolean} 是否触发了熔断
     */
    noteFailure(index) {
        if (!Number.isInteger(index) || index < 0 || index >= this.credentials.length) return false;
        const rec = this._bumpStreak(this.failureStreaks, index, this.breakerWindowMs);
        if (rec.count >= TenantTokenManager.BREAKER_THRESHOLD) {
            const over = rec.count - TenantTokenManager.BREAKER_THRESHOLD;
            const duration = Math.min(
                TenantTokenManager.BREAKER_BASE * 2 ** over,
                TenantTokenManager.BREAKER_MAX
            );
            this.markRateLimited(index, duration, 'breaker');
            return true;
        }
        return false;
    }

    /**
     * 记录一次软冷却（429），按连续次数指数退避
     * @param {number} index
     * @param {Object} [opts]
     * @param {boolean} [opts.fromFallback=false] - 是否来自全池兜底探测（是则不计入连续次数）
     * @returns {number} 本次冷却时长（毫秒）
     */
    noteSoftRateLimit(index, {fromFallback = false} = {}) {
        if (!Number.isInteger(index) || index < 0 || index >= this.credentials.length) return 0;
        // 兜底探测不推进连续计数（否则重试本身会把账号越推越冷），仅施加基础冷却时长
        const streak = fromFallback
            ? 1
            : this._bumpStreak(this.softStreaks, index, this.softWindowMs).count;
        const duration = Math.min(
            TenantTokenManager.SOFT_RATE_BASE * 2 ** (streak - 1),
            TenantTokenManager.SOFT_RATE_MAX
        );
        this.markRateLimited(index, duration, 'soft');
        this.noteSoftDemotion(index, fromFallback);
        return duration;
    }

    /**
     * 把刷新得到的新 token 写回内存与磁盘
     *
     * 刷新会轮换 refresh token：只改内存不落盘，重启后旧 RT 已失效，
     * 下次 401 求证会直接把健康号判死。落盘复用同一凭证文件与原子写。
     * @param {number} index
     * @param {{accessToken: string, refreshToken?: string, expiresIn?: number, domain?: string}} tokens
     * @returns {boolean}
     */
    applyRefreshedTokens(index, tokens) {
        if (!Number.isInteger(index) || index < 0 || index >= this.credentials.length) return false;
        const entry = this.credentials[index];
        if (!entry?.data || !tokens?.accessToken) return false;

        const now = Math.floor(Date.now() / 1000);
        entry.data.bearer_token = tokens.accessToken;
        if (tokens.refreshToken) entry.data.refresh_token = tokens.refreshToken;
        if (tokens.domain) entry.data.domain = tokens.domain;
        entry.data.created_at = now;
        if (Number.isFinite(tokens.expiresIn) && tokens.expiresIn > 0) {
            entry.data.expires_in = tokens.expiresIn;
        }

        try {
            this.ensureDirExists();
            writeJsonAtomic(entry.filePath, entry.data, {spaces: 4, backup: true});
            logger.info(`[CodeBuddy] 凭证 #${index} token 刷新结果已写回`);
            broadcast('codebuddy-credentials-changed').catch(() => {});
            return true;
        } catch (error) {
            logger.error(`[CodeBuddy] 凭证 #${index} 写回刷新 token 失败: ${error.message}`);
            return false;
        }
    }

    /**
     * 记录一次「refresh 明确判定会话失效（dead）」。
     * 首次 dead 先容忍，连续累加到达阈值才禁用该凭证，避免单次上游拒绝误杀健康号。
     * 需要持久化：重启后计数归零会让已失效的号重新被选中。
     * @param {number} index
     * @returns {{count: number, disabled: boolean, threshold: number}}
     */
    noteSessionDead(index) {
        const threshold = TenantTokenManager.SESSION_DEAD_THRESHOLD;
        if (!Number.isInteger(index) || index < 0 || index >= this.credentials.length) {
            return {count: 0, disabled: false, threshold};
        }
        const count = (this.sessionDeadFails.get(index) || 0) + 1;
        this.sessionDeadFails.set(index, count);
        let disabled = false;
        if (count >= threshold) {
            if (!this.disabledIndexes.includes(index)) {
                this.disabledIndexes.push(index);
            }
            disabled = true;
            if (this.currentIndex === index) {
                this.currentIndex = this._firstAvailableInOrder();
            }
            logger.warn(
                `[CodeBuddy] 凭证 #${index} 连续 ${count} 次 refresh 明确拒绝，已禁用`
            );
        } else {
            logger.warn(
                `[CodeBuddy] 凭证 #${index} refresh 明确拒绝（${count}/${threshold}，暂不禁用）`
            );
        }
        this.saveState();
        return {count, disabled, threshold};
    }

    /**
     * 清零某项凭证的会话失效计数（成功调用或手动重置后调用）
     * @param {number} index
     */
    clearSessionDead(index) {
        if (!Number.isInteger(index)) return;
        if (this.sessionDeadFails.delete(index)) {
            this.saveState();
        }
    }

    /**
     * 记录一次软限流命中，推进「软降级」独立计数并在达阈值时降级到队尾
     *
     * 为什么不复用 softStreaks：它在冷却自然过期时被清零，而软降级要解决的正是
     * 「冷却恢复→回到队首→再次撞墙」的抖动，计数必须跨冷却过期保留到窗口结束。
     * 兜底探测（fromFallback）不推进，避免重试本身把账号越推越后。
     * @param {number} index
     * @param {boolean} [fromFallback=false]
     * @returns {boolean} 本次是否（重新）触发降级
     */
    noteSoftDemotion(index, fromFallback = false) {
        if (fromFallback) return false;
        if (!Number.isInteger(index) || index < 0 || index >= this.credentials.length) return false;
        const rec = this._bumpStreak(this.demotionStreaks, index, this.demotionWindowMs);
        if (rec.count < TenantTokenManager.DEMOTE_THRESHOLD) return false;
        const until = Date.now() + this.demotionWindowMs;
        const existing = this.softDemoted.get(index);
        if (existing && existing.until >= until) return false;
        this.softDemoted.set(index, {until, strikes: rec.count});
        const filename = basename(this.credentials[index].filePath);
        logger.warn(
            `Credential #${index} (${filename}) 窗口内连续限流 ${rec.count} 次，临时降级到队尾 ${Math.round(this.demotionWindowMs / 1000)}s`
        );
        return true;
    }

    /**
     * 凭证当前是否处于软降级（排到队尾）状态；过期惰性清理并回位
     * @param {number} index
     * @returns {boolean}
     */
    isSoftDemoted(index) {
        const rec = this.softDemoted.get(index);
        if (!rec) return false;
        if (Date.now() >= rec.until) {
            this.softDemoted.delete(index);
            this.demotionStreaks.delete(index);
            return false;
        }
        return true;
    }

    /**
     * 获取软降级剩余时间（供面板展示）
     * @param {number} index
     * @returns {{demoted: boolean, remainingMs: number, strikes: number}}
     */
    getSoftDemotionInfo(index) {
        if (!this.isSoftDemoted(index)) return {demoted: false, remainingMs: 0, strikes: 0};
        const rec = this.softDemoted.get(index);
        return {demoted: true, remainingMs: Math.max(0, rec.until - Date.now()), strikes: rec.strikes || 0};
    }

    /**
     * 记录一次成功：清零连续失败/软冷却计数，并解除软降级
     * @param {number} index
     */
    noteSuccess(index) {
        if (!Number.isInteger(index)) return;
        this.failureStreaks.delete(index);
        this.softStreaks.delete(index);
        // 成功一次证明账号已恢复，软降级立即回位
        this.softDemoted.delete(index);
        this.demotionStreaks.delete(index);
        // 成功调用本身就证明会话仍有效
        this.sessionDeadFails.delete(index);
    }

    /**
     * 计算"冷却到次日 04:00"的毫秒数（余额不足 402 用）
     * @returns {number}
     */
    static untilNext4AM() {
        const now = new Date();
        const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 4, 0, 0, 0);
        if (next.getTime() <= now.getTime()) {
            next.setDate(next.getDate() + 1);
        }
        return next.getTime() - now.getTime();
    }

    /**
     * 重置单项凭证的冷却状态
     * 仅清除目标 index 的冷却标记；可选同时解除禁用
     * 本方法不触发 broadcast（由调用方按需广播），避免集群广播往返风暴
     * @param {number} index - 凭证索引
     * @param {Object} [options]
     * @param {boolean} [options.clearDisabled=false] - 是否同时解除禁用
     * @returns {{ok: boolean, wasRateLimited: boolean, wasDisabled: boolean, reason?: string}}
     */
    resetRateLimit(index, {clearDisabled = false} = {}) {
        if (!Number.isInteger(index) || index < 0 || index >= this.credentials.length) {
            return {ok: false, wasRateLimited: false, wasDisabled: false, reason: 'invalid-index'};
        }

        const wasRateLimited = this.rateLimitedIndexes.has(index);
        const wasAccountRestricted = this.accountRestrictions.has(index);
        this.accountRestrictions.delete(index);
        this.rateLimitedIndexes.delete(index);
        this.failureStreaks.delete(index);
        this.softStreaks.delete(index);
        this.softDemoted.delete(index);
        this.demotionStreaks.delete(index);
        this.sessionDeadFails.delete(index);
        for (const key of [...this.modelCooldowns.keys()]) {
            if (String(key).startsWith(`${index}:`)) this.modelCooldowns.delete(key);
        }

        let wasDisabled = false;
        if (clearDisabled) {
            const pos = this.disabledIndexes.indexOf(index);
            if (pos >= 0) {
                this.disabledIndexes.splice(pos, 1);
                wasDisabled = true;
            }
        }
        // 冷却里含落盘的长时锁（balance/quota），重置后必须同步落盘，否则重启会复活
        this.saveState();

        logger.info(
            `Credential #${index} 状态已重置 (限速=${wasRateLimited}, 禁用=${wasDisabled}, 风控限制=${wasAccountRestricted})`
        );
        return {ok: true, wasRateLimited, wasDisabled, wasAccountRestricted};
    }

    /**
     * 积分恢复后解除账号级余额冷却（reason==='balance'）
     * 仅清 balance，不动限速/熔断/模型级 quota 锁等其他冷却；有清除时落盘并广播给其他 worker
     * @param {string} userId - 账号 user_id
     * @param {Object} [options]
     * @param {boolean} [options.notify=true] - 是否广播给集群其他 worker（接收侧传 false 防往返）
     * @returns {boolean} 是否清掉了一条余额冷却
     */
    clearBalanceCooldown(userId, {notify = true} = {}) {
        if (!userId) return false;
        let cleared = false;
        for (let i = 0; i < this.credentials.length; i++) {
            const data = this.credentials[i]?.data;
            if (!data || String(data.user_id) !== String(userId)) continue;
            const rec = this.rateLimitedIndexes.get(i);
            if (!rec || rec.reason !== 'balance') continue;
            this.rateLimitedIndexes.delete(i);
            cleared = true;
        }
        if (!cleared) return false;
        // balance 冷却会落盘，解除后必须同步写盘，否则重启会复活
        this.saveState();
        if (notify) broadcast('codebuddy-balance-cooldown-cleared', {userId}).catch(() => {});
        logger.info(`Credential balance cooldown cleared for user ${userId}`);
        return true;
    }

    /**
     * 获取上次返回的凭证索引
     * @returns {number|null}
     */
    getLastReturnedIndex() {
        return this.lastReturnedIndex;
    }

    /**
     * 标记上次使用的凭证为 429 限速（保留兼容；新代码应优先按请求传 index）
     * @param {number} [durationMs] - 限速持续时间（毫秒）
     * @param {string} [reason='soft'] - 冷却来源标签
     */
    markLastReturnedRateLimited(durationMs, reason = 'soft') {
        if (this.lastReturnedIndex !== null) {
            this.markRateLimited(this.lastReturnedIndex, durationMs, reason);
        }
    }

    /**
     * 添加新凭证（完整数据）
     * @param {Object} credentialData
     * @param {string} [filename]
     * @returns {boolean}
     */
    addCredentialWithData(credentialData, filename = null) {
        if (!credentialData.created_at) {
            credentialData.created_at = Math.floor(Date.now() / 1000);
        }

        // 同一用户只保留最新凭证，更新而非新增
        const userId = credentialData.user_id;
        if (userId) {
            const existing = this.credentials.find(c => c.data.user_id === userId);
            if (existing) {
                try {
                    this.ensureDirExists();
                    writeJsonAtomic(existing.filePath, credentialData, {spaces: 4, backup: true});
                    logger.debug(`Updated existing credential for user: ${userId}`);
                    this.loadAllTokens();
                    this.autoSelectByUserId(userId);
                    broadcast('codebuddy-credentials-changed').catch(() => {});
                    return true;
                } catch (error) {
                    logger.error(`Failed to update credential: ${error.message}`);
                    return false;
                }
            }
        }

        if (!filename) {
            const timestamp = credentialData.created_at;
            const safeUserId = String(userId || 'unknown')
                .replace(/[^a-zA-Z0-9._-]/g, '')
                .slice(0, 20);
            filename = `codebuddy_${safeUserId}_${timestamp}.json`;
        }

        if (!filename.endsWith('.json')) {
            filename += '.json';
        }

        const filePath = join(this.credsDir, filename);

        try {
            this.ensureDirExists();
            writeJsonAtomic(filePath, credentialData, {spaces: 4, backup: true});
            logger.debug(`Added new tenant credential: ${filename}`);
            this.loadAllTokens();
            this.autoSelectByUserId(userId);
            broadcast('codebuddy-credentials-changed').catch(() => {});
            return true;
        } catch (error) {
            logger.error(`Failed to save credential: ${error.message}`);
            return false;
        }
    }

    /**
     * 新凭证入列后把它排到优先级第一位
     *
     * 不触碰其他号的冷却/禁用状态："加了个新号"不等于"其他号的冷却都不算数了"，
     * 那会把 402 余额不足之类的真实状态一起抹掉。
     *
     * 用户已经排过序时不打断他的顺序：新号补到队尾排队。
     * @param {string} userId
     */
    autoSelectByUserId(userId) {
        if (!userId) return;
        if (this.priorityOrder.length > 0) {
            // 已排过序时新账号由 _prunePriorityOrder 补到队尾，不改变当前活跃号
            return;
        }
        const idx = this.credentials.findIndex((c) => c.data.user_id === userId);
        if (idx < 0) return;

        // 用"新号在最前，其余保持加载顺序"建立初始优先级
        const key = basename(this.credentials[idx].filePath);
        const others = this.credentials
            .map((c) => basename(c.filePath))
            .filter((f) => f !== key);
        this.priorityOrder = [key, ...others];
        // 新号插到队首就是当前调度意图：让它成为当前活跃号
        this.currentIndex = idx;
        this.saveState();
        broadcast('codebuddy-state-changed').catch(() => {});
        logger.debug(`New credential promoted to priority head: ${key}`);
    }

    /**
     * 删除凭证
     * @param {number} index
     * @returns {boolean}
     */
    deleteCredential(index) {
        try {
            if (index < 0 || index >= this.credentials.length) {
                logger.error(`Invalid credential index for deletion: ${index}`);
                return false;
            }

            const filePath = this.credentials[index].filePath;
            const filename = basename(filePath);

            if (existsSync(filePath)) {
                unlinkSync(filePath);
                logger.debug(`Deleted credential file: ${filename}`);
            } else {
                logger.warn(`Credential file already missing: ${filename}`);
            }

            // 更新禁用索引：移除被删除的索引，大于它的索引减一
            this.disabledIndexes = this.disabledIndexes
                .filter(i => i !== index)
                .map(i => i > index ? i - 1 : i);

            // 同步平移限速索引，避免下标错位产生"幽灵冷却"
            this._shiftRateLimitedIndexes(index);

        const wasCurrent = this.currentIndex === index;
        const currentKey = this._credentialKey(this.currentIndex);
        this.loadAllTokens();
        if (wasCurrent) {
            this.currentIndex = this._firstAvailableInOrder();
        }
            // 平移后的冷却按新下标对应的文件名重新落盘
            this.saveState();
            broadcast('codebuddy-credentials-changed').catch(() => {});
            return true;
        } catch (error) {
            logger.error(`Failed to delete credential at index ${index}: ${error.message}`);
            return false;
        }
    }

    /**
     * 切换凭证的启用/禁用状态
     * @param {number} index - 凭证索引
     * @returns {{disabled: boolean}} 切换后的禁用状态
     */
    toggleCredentialDisable(index) {
        if (index < 0 || index >= this.credentials.length) {
            logger.error(`Invalid credential index for toggle disable: ${index}`);
            return {disabled: false};
        }

        const pos = this.disabledIndexes.indexOf(index);
        if (pos >= 0) {
            this.disabledIndexes.splice(pos, 1);
            logger.debug(`Credential #${index} enabled: ${basename(this.credentials[index].filePath)}`);
        } else {
            this.disabledIndexes.push(index);
            logger.debug(`Credential #${index} disabled: ${basename(this.credentials[index].filePath)}`);
            // 禁用的是当前活跃号时，顺延到顺序里下一个可用号并固定
            if (this.currentIndex === index) {
                this.currentIndex = this._firstAvailableInOrder();
            }
        }

        this.saveState();
        broadcast('codebuddy-state-changed').catch(() => {});
        return {disabled: this.disabledIndexes.includes(index)};
    }

    /**
     * 获取所有凭证信息
     * @returns {Array}
     */
    getCredentialsInfo() {
        // 活跃号判定与选号规则一致：当前活跃号可用就是它；否则按顺序第一个可用的号
        let activeIndex = null;
        for (let i = 0; i < this.credentials.length; i++) {
            if (this.disabledIndexes.includes(i)) continue;
            if (this.isRateLimited(i)) continue;
            if (this.isAccountRestricted(i)) continue;
            if (this.isTokenExpired(this.credentials[i].data)) continue;
            if (i === this.currentIndex) {
                activeIndex = i;
                break;
            }
        }
        const orderedKeys = this.priorityOrder.length > 0
            ? this.priorityOrder
            : this.credentials.map((c) => basename(c.filePath));
        if (activeIndex === null) {
            for (const key of orderedKeys) {
                const i = this.credentials.findIndex((c) => basename(c.filePath) === key);
                if (i < 0) continue;
                if (this.disabledIndexes.includes(i)) continue;
                if (this.isRateLimited(i)) continue;
                if (this.isAccountRestricted(i)) continue;
                if (this.isTokenExpired(this.credentials[i].data)) continue;
                activeIndex = i;
                break;
            }
        }

        const list = this.credentials.map((cred, index) => {
            const data = cred.data;
            const filename = basename(cred.filePath);

            const isExpired = this.isTokenExpired(data);
            let expiresAt = null;
            let timeRemaining = null;

            if (data.created_at && data.expires_in) {
                expiresAt = data.created_at + data.expires_in;
                timeRemaining = expiresAt - Math.floor(Date.now() / 1000);
            }

            let timeRemainingStr = 'Unknown';
            if (timeRemaining !== null) {
                if (timeRemaining <= 0) {
                    timeRemainingStr = 'Expired';
                } else {
                    const days = Math.floor(timeRemaining / 86400);
                    const hours = Math.floor((timeRemaining % 86400) / 3600);
                    const minutes = Math.floor((timeRemaining % 3600) / 60);
                    timeRemainingStr =
                        days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
                }
            }

            const userInfo = data.user_info || {};

            const isDisabled = this.disabledIndexes.includes(index);
            const isDomainBlocked = (() => {
                try {
                    return BLOCKED_DOMAINS.includes(new URL(getCodebuddyBaseUrl(data.base_url)).host);
                } catch {
                    return false;
                }
            })();

            // 冷却态（isRateLimited 顺带惰性清理过期标记）
            const isRateLimited = this.isRateLimited(index);
            const cooldown = isRateLimited ? this.rateLimitedIndexes.get(index) : null;
            const rateLimitUntil = cooldown ? cooldown.expiry : null;
            const rateLimitRemainingMs = cooldown ? Math.max(0, cooldown.expiry - Date.now()) : 0;
            const rateLimitReason = cooldown ? cooldown.reason : null;

            const restriction = this.accountRestrictions.get(index) || null;
            const isAccountRestricted = restriction !== null;

            // 不可路由原因（优先级：域名废弃 > 禁用 > 风控限制 > 冷却 > 过期），null 表示可路由
            let unroutableReason = null;
            if (isDomainBlocked) unroutableReason = 'domain-blocked';
            else if (isDisabled) unroutableReason = 'disabled';
            else if (isAccountRestricted) unroutableReason = 'account-restricted';
            else if (isRateLimited) unroutableReason = 'rate-limited';
            else if (isExpired) unroutableReason = 'expired';

            // 模型级冷却清单（账号仍可用，仅这些模型被锁；顺带惰性清理过期项）
            const nowMs = Date.now();
            const modelCooldowns = [];
            for (const [key, rec] of this.modelCooldowns) {
                const sep = String(key).indexOf(':');
                if (Number(String(key).slice(0, sep)) !== index) continue;
                const expiry = this._modelCooldownExpiry(rec);
                if (nowMs >= expiry) {
                    this.modelCooldowns.delete(key);
                    this.modelSoftStreaks.delete(key);
                    continue;
                }
                const remainingMs = expiry - nowMs;
                modelCooldowns.push({
                    model: String(key).slice(sep + 1),
                    remainingMs,
                    remainingStr: formatDuration(remainingMs),
                    resetAt: rec?.resetAt ?? null,
                    source: rec?.source ?? null
                });
            }
            modelCooldowns.sort((a, b) => a.remainingMs - b.remainingMs);

            // 窗口内连续失败计数（未达阈值；达阈值则已转入账号级冷却）
            const failureStreak = this.failureStreaks.get(index)?.count || 0;

            return {
                index,
                filename,
                userId: data.user_id || 'unknown',
                email: userInfo.email || data.user_id,
                name: userInfo.name,
                createdAt: data.created_at,
                expiresIn: data.expires_in,
                expiresAt,
                timeRemaining,
                timeRemainingStr,
                isExpired,
                isDisabled,
                isDomainBlocked,
                isRateLimited,
                rateLimitUntil,
                rateLimitRemainingMs,
                rateLimitRemainingStr: isRateLimited ? formatDuration(rateLimitRemainingMs) : '—',
                rateLimitReason,
                isAccountRestricted,
                accountRestrictedReason: restriction?.reason || null,
                accountRestrictedAt: restriction?.at || null,
                modelCooldowns,
                failureStreak,
                // 软降级：窗口内连续限流达阈值后临时排到队尾（面板展示）
                isSoftDemoted: this.isSoftDemoted(index),
                softDemotionRemainingMs: this.getSoftDemotionInfo(index).remainingMs,
                softDemotionStrikes: this.getSoftDemotionInfo(index).strikes,
                breakerThreshold: TenantTokenManager.BREAKER_THRESHOLD,
                priorityRank: this.priorityOrder.length > 0
                    ? this.priorityOrder.indexOf(filename)
                    : orderedKeys.indexOf(filename),
                isActive: activeIndex === index && unroutableReason === null,
                isRoutable: unroutableReason === null,
                unroutableReason,
                tokenType: data.token_type || 'Bearer',
                scope: data.scope,
                domain: data.domain,
                hasRefreshToken: !!data.refresh_token,
                sessionDeadFails: this.sessionDeadFails.get(index) || 0,
                sessionDeadThreshold: TenantTokenManager.SESSION_DEAD_THRESHOLD,
                baseUrl: getCodebuddyBaseUrl(data.base_url),
                enterpriseId: data.enterprise_id || '',
                enterpriseName: data.enterprise_name || '',
                departmentInfo: data.department_info || '',
                // 出口信息（脱敏，隐藏代理账号密码），面板据此展示账号隔离状态
                egress: describeProxyForLog(resolveProxyForCredential({...data, filename}))
            };
        });

        // 排过优先级就按优先级顺序返回面板：前端直接按数组顺序渲染，
        // 若这里仍按文件加载顺序给出，拖完松手后 loadCredentials 会把顺序排回去，
        // 用户看到的就是"拖了但没生效"。
        // index 保留原始下标不动 —— 删除/禁用/设活跃都靠它定位。
        list.sort((a, b) => a.priorityRank - b.priorityRank);
        return list;
    }

    /**
     * 获取调度摘要（供管理面板标题徽标使用）
     * @returns {{currentIndex: number, rateLimitedCount: number, modelCooldownCount: number, softDemotedCount: number, priorityOrderEnabled: boolean}}
     */
    getRotationInfo() {
        return {
            currentIndex: this.currentIndex,
            rateLimitedCount: this.rateLimitedIndexes.size,
            modelCooldownCount: this.modelCooldowns.size,
            softDemotedCount: this.softDemoted.size,
            accountRestrictedCount: this.accountRestrictions.size,
            priorityOrderEnabled: this.priorityOrder.length > 0
        };
    }

    /**
     * 出口隔离审计（供面板/启动日志展示）：找出共用同一出口的账号
     * @returns {{total:number, isolated:number, sharedGroups:Array<{egress:string, accounts:string[]}>, groups:Object<string,string[]>}}
     */
    getEgressAudit() {
        return auditEgressIsolation(this.credentials.map((c) => c.data));
    }

    /**
     * 获取当前凭证信息
     * @returns {Object}
     */
    getCurrentCredentialInfo() {
        if (this.credentials.length === 0) {
            return {status: 'no_credentials'};
        }

        if (this.currentIndex < 0 || this.currentIndex >= this.credentials.length) {
            this.currentIndex = this._firstAvailableInOrder();
        }

        const credential = this.credentials[this.currentIndex];
        return {
            status: 'active',
            index: this.currentIndex,
            filename: basename(credential.filePath),
            userId: credential.data.user_id || 'unknown'
        };
    }

    /**
     * 检查是否有可用凭证
     * @returns {boolean}
     */
    hasCredentials() {
        return this.credentials.length > 0;
    }

    /**
     * 从磁盘重新加载所有凭证和状态（多进程同步用）
     */
    reload() {
        this.loadAllTokens();
        this.loadState();
    }
}

export {TenantTokenManager};
