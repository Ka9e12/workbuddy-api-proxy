/**
 * 上游重置时刻解析
 *
 * 上游 6004（模型额度用完）和 429 的错误文本里常带重置时刻，例如：
 *   「您的使用量已超出频率限制，将在 2026-10-22 20:05:02 UTC+8 重置」
 * 不同站点/语言可能给出 ISO 时间或时区偏移，统一解析为毫秒时间戳，
 * 冷却结束时间直接对齐上游墙钟，避免固定时长导致的「早醒又撞墙」或「白等」。
 */

const RESET_PATTERN = /将在\s*(.+?)\s*重置/;
// 国际站 6004/429 文案是英文，且关键字在时间戳前面：
//   「your usage will reset at 2026-10-16 11:34:04 UTC+8, alternatively ...」
// 中文是「将在 <时间> 重置」，关键字在时间戳后面，所以两种写法必须各有一条正则，
// 不能靠放宽中文模式去覆盖（参考 dsh-connect-workbuddy/src/probe.ts）。
const RESET_PATTERN_EN = /(?:reset|resets|refresh|refreshes)\s+(?:at|on)\s+([^,\n;]+)/i;
const ISO_PATTERN = /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(?:(Z)|((?:UTC|GMT)\s*[+-]\s*\d{1,2}(?::?\d{2})?)|([+-]\d{2}:?\d{2}))?/i;

/**
 * 把「UTC+8 / GMT+8 / UTC+08:00 / +08:00」这类时区后缀换算成分钟偏移
 * 无后缀按东八区处理（上游主体是国内/国际站，文案给的是本地时间）
 * @param {string} [tz]
 * @returns {number}
 */
export function parseTimezoneOffsetMinutes(tz) {
    if (!tz) return 8 * 60;
    const m = String(tz).match(/([+-])\s*(\d{1,2})(?::?(\d{2}))?/);
    if (!m) return 8 * 60;
    const sign = m[1] === '-' ? -1 : 1;
    return sign * (Number(m[2]) * 60 + Number(m[3] || 0));
}

/**
 * 从上游错误文本中解析重置时刻
 * @param {string} [message] - 上游返回的原始错误信息或文本
 * @returns {number} 毫秒时间戳；解析不到或不在未来时返回 0
 */
export function parseResetAt(message) {
    if (!message || typeof message !== 'string') return 0;
    const text = String(message);

    // 优先取重置子句里的片段，避免文本中其它日期干扰
    const inResetClause = text.match(RESET_PATTERN) || text.match(RESET_PATTERN_EN);
    const candidates = [];
    if (inResetClause) candidates.push(inResetClause[1]);
    candidates.push(text);

    for (const candidate of candidates) {
        const m = String(candidate).match(ISO_PATTERN);
        if (!m) continue;
        const [, datePart, zulu, utcTz, offset] = m;
        // 「2026-10-22 20:05:02」既非标准 ISO 也可能被 Date.parse 当本地时间，统一手动拼成带偏移
        const [date, time] = datePart.replace('T', ' ').split(' ');
        const [y, mo, d] = date.split('-').map(Number);
        const [h, mi, sec = 0] = time.split(':').map(Number);
        const msMatch = time.match(/\.(\d+)/);
        const ms = msMatch ? Number(msMatch[1].padEnd(3, '0').slice(0, 3)) : 0;

        let offsetMinutes;
        if (zulu) offsetMinutes = 0;
        else if (utcTz) offsetMinutes = parseTimezoneOffsetMinutes(utcTz);
        else if (offset) offsetMinutes = parseTimezoneOffsetMinutes(offset);
        else offsetMinutes = 8 * 60;

        // 手动用 UTC 构造，避免依赖宿主时区
        const utcMs = Date.UTC(y, mo - 1, d, h, mi, sec, ms) - offsetMinutes * 60 * 1000;
        if (!Number.isFinite(utcMs)) continue;
        if (utcMs > Date.now()) return utcMs;
    }
    return 0;
}

/**
 * 解析 Retry-After 头（秒数或 HTTP 日期）
 * @param {string|number|null|undefined} value
 * @returns {number} 毫秒时间戳；无效返回 0
 */
export function parseRetryAfter(value) {
    if (value === null || value === undefined) return 0;
    const str = String(value).trim();
    if (!str) return 0;
    if (/^\d+$/.test(str)) {
        const secs = Number(str);
        return secs > 0 ? Date.now() + secs * 1000 : 0;
    }
    const ts = Date.parse(str);
    return Number.isFinite(ts) && ts > Date.now() ? ts : 0;
}

/**
 * 解析「x 分钟后重置」这类相对文案
 * @param {string} [message]
 * @returns {number} 毫秒时间戳；无匹配返回 0
 */
export function parseRelativeResetAt(message) {
    if (!message) return 0;
    const m = String(message).match(/(\d+)\s*(秒|分钟|分|小时|天)\s*(?:后|之后)\s*(?:重置|恢复)/);
    if (!m) return 0;
    const n = Number(m[1]);
    const unitMs = {'秒': 1000, '分钟': 60 * 1000, '分': 60 * 1000, '小时': 3600 * 1000, '天': 86400 * 1000}[m[2]];
    if (!unitMs || !Number.isFinite(n)) return 0;
    return Date.now() + n * unitMs;
}

/**
 * 综合解析：绝对时刻优先，其次相对文案
 * @param {string} [message]
 * @returns {number}
 */
export function extractResetAt(message) {
    return parseResetAt(message) || parseRelativeResetAt(message) || 0;
}
