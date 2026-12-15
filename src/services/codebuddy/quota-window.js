/**
 * 上游 usage.quota 窗口解析
 *
 * 上游在每条响应的 `usage.quota` 里给出当前账号该模型的 24h 窗口已用百分比与重置时刻：
 *   "quota": {"model": "deepseek-v4.1-flash", "percent": 95, "reset_at": 1797350400, "shared_models": [...]}
 *
 * `percent` 是「已用」整数百分比（0~100），`reset_at` 是 unix 秒（字符串或数字两种写法都见过）。
 * 这个字段只对免费/促销档模型下发，付费档没有——没有时只能回退到本地 token 估算。
 *
 * 参考 workbuddy2api-panel 的解析（internal/server/logging.go:284-302、:381-388）。
 *
 * @module services/codebuddy/quota-window
 */

/**
 * 解析上游 reset_at（秒级时间戳，兼容字符串/数字；>1e12 视为毫秒）
 * @param {any} raw
 * @returns {number} 毫秒时间戳；无效返回 0
 */
export function parseQuotaResetAt(raw) {
    if (raw === null || raw === undefined) return 0;
    let n;
    if (typeof raw === 'number') {
        n = raw;
    } else if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return 0;
        n = Number(trimmed);
    } else {
        return 0;
    }
    if (!Number.isFinite(n) || n <= 0) return 0;
    // 上游给的是 unix 秒；万一哪天给毫秒也能兜住
    return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
}

/**
 * 从上游 usage 对象里解析 quota 窗口
 * @param {Object} usage - 上游 usage（流式帧或聚合结果里的 usage）
 * @returns {{model: string, percent: number, resetAt: number, sharedModels: string[]}|null}
 */
export function parseUsageQuota(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const q = usage.quota;
    if (!q || typeof q !== 'object') return null;

    const percentRaw = Number(q.percent);
    if (!Number.isFinite(percentRaw) || percentRaw < 0) return null;
    const resetAt = parseQuotaResetAt(q.reset_at);
    if (!resetAt) return null;

    return {
        model: String(q.model || '').trim(),
        percent: Math.max(0, Math.min(100, percentRaw)),
        resetAt,
        sharedModels: Array.isArray(q.shared_models) ? q.shared_models.map(String) : []
    };
}
