/**
 * 11128 降级策略记忆
 * @module services/codebuddy/channel-strategy
 *
 * 为什么需要它
 * ------------
 * 降级是「先失败再修正」：每个请求都要先撞一次 11128，剥离一次，折叠一次，
 * 才能拿到 200。一次对话动辄几十轮，等于把这段代价重复几十遍 ——
 * 3 次上游请求、好几秒等待，日志也被刷满。
 *
 * 但触发条件其实很稳定：同一个客户端每次都发同一套 system 模板。
 * 所以按「system 首句」记下这个客户端需要哪一档，下个请求直接用，
 * 不再重复试错。
 *
 * 记忆什么
 * --------
 * 只记策略档位（none / strip / fold），不记请求内容。
 * 键是 system 首句的短哈希 —— 同一客户端同一模板稳定命中，
 * 换了模板自然失效，不需要手动清理。
 *
 * 为什么按「首句」而不是整条 system
 * ------------------------------
 * 整条 system 会随对话上下文变化（工具列表、目录信息、git 状态都可能拼进去），
 * 拿整条做键永远命中不了。而上游只扫「开头」，首句正是决定命中的那一段。
 *
 * 失效与过期
 * ----------
 * - 策略若失效（记为 strip 但仍被拦），调用方会降级并从记忆里摘掉，回落到试错。
 * - 条目带 TTL：上游规则随时会变，长期记住一个过时策略比不记更糟。
 */

/** 策略档位 */
export const STRATEGY = {
    NONE: 'none', // 直传即可，不需要改写
    STRIP: 'strip', // 剥离开头身份句
    FOLD: 'fold', // 整条 system 折进 user
    SPLIT: 'split', // 第三档 a：最长 system 按句界拆成多条 system
    MINIMAL: 'minimal' // 第三档 b：句界拆分 + 最小中性 system
};

/** 记忆有效期：上游规则会变，记住太久反而拖累 */
const TTL_MS = 30 * 60 * 1000;

/** 上限，防止长跑进程无限增长 */
const MAX_ENTRIES = 200;

/** key → {strategy, expireAt} */
const memory = new Map();

/**
 * 取 system 首句（用于做键）。
 *
 * 只取第一行：上游只扫「开头」，第一行正是决定命中的那一段。
 * 不能用「前 N 个字符」——那样工具列表、目录信息等后续上下文一变，
 * 同一个客户端的键就跟着变，记忆永远命中不了。
 */
function firstSentenceOf(payload) {
    if (!payload || !Array.isArray(payload.messages)) return '';
    const sys = payload.messages.find((m) => m && (m.role === 'system' || m.role === 'developer'));
    if (!sys || typeof sys.content !== 'string') return '';
    // 取第一行并去掉首尾空白：客户端模板的换行风格差异不应影响命中
    const firstLine = sys.content.split(/\r?\n/, 1)[0].trim();
    // 首行过长时截断（极少见：一般身份句都在一行内）
    return firstLine.slice(0, 200);
}

/**
 * 短哈希：避免把 system 内容（可能含用户信息）长期驻留内存。
 *
 * 用 FNV-1a，够快且分布均匀；这里不用于安全场景，不需要加密哈希。
 */
function shortHash(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
}

function keyOf(payload, upstream) {
    const first = firstSentenceOf(payload);
    if (!first) return null;
    return `${upstream}|${shortHash(first)}`;
}

/**
 * 显式传入键前缀做查询/记录。
 *
 * 为什么需要这个入口：降级过程中 payload 会被原地改写（剥离会删掉首句），
 * 写入记忆时 payload 的首行已经和读记忆时不同，键自然对不上。
 * 调用方应在改写**之前**算出键，之后一直用这个键。
 *
 * @param {string} keyAnchor - 改写前的首句
 * @param {string} upstream
 * @returns {string|null}
 */
function keyFromAnchor(keyAnchor, upstream) {
    if (!keyAnchor || !upstream) return null;
    return `${upstream}|${shortHash(keyAnchor)}`;
}

/**
 * 取「会被改写的首句」，供调用方在改写前抓取。
 *
 * @param {Object} payload
 * @returns {string} 空串表示没有可用的首句
 */
export function strategyKeyAnchor(payload) {
    return firstSentenceOf(payload);
}

/**
 * 用显式键查记忆。
 */
export function recallStrategyByKey(keyAnchor, upstream) {
    const key = keyFromAnchor(keyAnchor, upstream);
    if (!key) return null;
    const entry = memory.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expireAt) {
        memory.delete(key);
        return null;
    }
    return entry.strategy;
}

/**
 * 用显式键写记忆。
 */
export function rememberStrategyByKey(keyAnchor, upstream, strategy) {
    const key = keyFromAnchor(keyAnchor, upstream);
    if (!key || !strategy) return;
    memory.delete(key);
    memory.set(key, {strategy, expireAt: Date.now() + TTL_MS});
    if (memory.size > MAX_ENTRIES) {
        const oldest = memory.keys().next().value;
        memory.delete(oldest);
    }
}

/**
 * 用显式键忘掉记忆。
 */
export function forgetStrategyByKey(keyAnchor, upstream) {
    const key = keyFromAnchor(keyAnchor, upstream);
    if (key) memory.delete(key);
}

/**
 * 查这个请求形态上次用了哪一档。
 *
 * @param {Object} payload
 * @param {string} upstream
 * @returns {string|null} STRATEGY 之一；没有记忆时返回 null（走试错）
 */
export function recallStrategy(payload, upstream) {
    const key = keyOf(payload, upstream);
    if (!key) return null;
    const entry = memory.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expireAt) {
        memory.delete(key);
        return null;
    }
    return entry.strategy;
}

/**
 * 记住这个请求形态该用哪一档。
 *
 * @param {Object} payload
 * @param {string} upstream
 * @param {string} strategy - STRATEGY 之一
 */
export function rememberStrategy(payload, upstream, strategy) {
    const key = keyOf(payload, upstream);
    if (!key || !strategy) return;

    // 先删再插，让 Map 的插入顺序近似 LRU
    memory.delete(key);
    memory.set(key, {strategy, expireAt: Date.now() + TTL_MS});

    if (memory.size > MAX_ENTRIES) {
        const oldest = memory.keys().next().value;
        memory.delete(oldest);
    }
}

/**
 * 忘掉这个请求形态的记忆（策略失效时调用）。
 *
 * @param {Object} payload
 * @param {string} upstream
 */
export function forgetStrategy(payload, upstream) {
    const key = keyOf(payload, upstream);
    if (key) memory.delete(key);
}

/**
 * 清空记忆（测试用）。
 */
export function clearStrategyMemory() {
    memory.clear();
}
