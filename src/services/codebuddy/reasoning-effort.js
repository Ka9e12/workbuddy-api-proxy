/**
 * 推理强度（reasoning_effort）映射
 *
 * 上游 /v3/config 的每个模型带 reasoning 元数据：
 *   - supportedEfforts: 可调档位（如 ['low','high','max']）
 *   - defaultEffort:    不指定时的默认档
 *   - effort:           固定档（模型只认这一档，没有 supportedEfforts）
 *   - canDisableThinking: 是否允许关闭思考；false 时关不掉，只能落到最低档
 *
 * 这里只做纯计算，不缓存、不碰网络；能力表由 api.js 按站点拉取后传入。
 */

/** 档位从弱到强。上游元数据目前出现过的值都在这里面。 */
export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

/** 客户端表达“关闭思考”的取值（Anthropic disabled 由 translator 转成 ''）。 */
const DISABLE_VALUES = new Set(['', 'none', 'off', 'disabled']);

export function normalizeEffort(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim().toLowerCase();
    return EFFORT_ORDER.includes(v) ? v : null;
}

export function isExplicitDisable(value) {
    if (typeof value !== 'string') return false;
    return DISABLE_VALUES.has(value.trim().toLowerCase());
}

function rank(effort) {
    return EFFORT_ORDER.indexOf(effort);
}

/** 在可调档位里取默认档：有 high 用 high，否则向上取最近，再不行取最高 */
function pickDefaultFromSupported(supported) {
    if (supported.includes('high')) return 'high';
    const ceil = supported.find((e) => rank(e) >= rank('high'));
    return ceil || supported[supported.length - 1];
}

/** 把任意档位收进可调档位集合：精确命中原样，否则向上取最近，超过最高取最高 */
function fitToSupported(effort, supported) {
    if (!supported.length) return effort;
    if (supported.includes(effort)) return effort;
    const ceil = supported.find((e) => rank(e) >= rank(effort));
    return ceil || supported[supported.length - 1];
}

/**
 * 从上游原始模型条目提取规范化推理元数据。
 * 没有可用信息时返回 null（调用方按“能力未知”处理）。
 */
export function extractReasoningMeta(rawModel) {
    const r = rawModel?.reasoning;
    if (!r || typeof r !== 'object') return null;
    const supported = Array.isArray(r.supportedEfforts)
        ? [...new Set(r.supportedEfforts.map(normalizeEffort).filter(Boolean))].sort((a, b) => rank(a) - rank(b))
        : [];
    const meta = {
        supportedEfforts: supported,
        defaultEffort: normalizeEffort(r.defaultEffort),
        fixedEffort: normalizeEffort(r.effort),
        canDisableThinking: typeof r.canDisableThinking === 'boolean' ? r.canDisableThinking : undefined
    };
    if (!supported.length && !meta.defaultEffort && !meta.fixedEffort && meta.canDisableThinking === undefined) {
        return null;
    }
    return meta;
}

/**
 * 决定最终发给上游的 reasoning_effort。
 *
 * @param {Object|null} meta - extractReasoningMeta 的结果；null 表示能力未知
 * @param {*} requestedRaw - 客户端请求里的 reasoning_effort 原值
 * @param {{disabled?: boolean, model?: string}} [options]
 * @returns {{effort: string|null, reason: string, source: 'client'|'upstream-meta'|'default'}}
 *          effort 为 null 表示不发这个字段（关闭思考或模型不支持）
 */
export function resolveReasoningEffort(meta, requestedRaw, {disabled = false, model = ''} = {}) {
    const requested = normalizeEffort(requestedRaw);
    const isHaiku = String(model).toLowerCase().includes('haiku');

    // 能力未知（目录拉取失败 / 上游没有该模型的 reasoning 字段）：
    // 只透传 low/medium/high，超出 high 的档位按旧行为钳到 high——
    // 对没有能力声明的模型发 xhigh/max 可能被上游 400。
    if (!meta) {
        if (disabled) return {effort: null, reason: 'disabled', source: 'client'};
        if (requested) {
            if (rank(requested) > rank('high')) {
                return {effort: 'high', reason: 'unknown-capability-clamped', source: 'default'};
            }
            return {effort: requested, reason: 'passthrough', source: 'client'};
        }
        if (isHaiku) return {effort: null, reason: 'haiku-no-reasoning', source: 'default'};
        return {effort: 'high', reason: 'default-high', source: 'default'};
    }

    const supported = meta.supportedEfforts || [];
    const fixed = meta.fixedEffort;

    if (disabled) {
        // canDisableThinking === false 是上游明确声明“关不掉”；
        // 缺省（undefined，国际站 deepseek 等）实测省略字段即不思考，按可关闭处理。
        if (meta.canDisableThinking === false) {
            const lowest = supported[0] || fixed || meta.defaultEffort;
            if (lowest) {
                return {effort: lowest, reason: 'cannot-disable', source: 'upstream-meta'};
            }
            return {effort: null, reason: 'cannot-disable-no-effort', source: 'upstream-meta'};
        }
        return {effort: null, reason: 'disabled', source: 'client'};
    }

    if (requested) {
        if (supported.length) {
            const fitted = fitToSupported(requested, supported);
            if (fitted === requested) return {effort: requested, reason: 'exact', source: 'client'};
            return {
                effort: fitted,
                reason: rank(fitted) > rank(requested) ? 'rounded-up' : 'clamped-to-max',
                source: 'upstream-meta'
            };
        }
        if (fixed) return {effort: fixed, reason: 'fixed-effort', source: 'upstream-meta'};
        return {effort: requested, reason: 'passthrough', source: 'client'};
    }

    // 客户端没指定：优先用上游默认档，其次固定档，再次可调档位里最接近 high 的
    if (meta.defaultEffort) {
        return {effort: fitToSupported(meta.defaultEffort, supported), reason: 'upstream-default', source: 'upstream-meta'};
    }
    if (fixed) return {effort: fixed, reason: 'fixed-effort', source: 'upstream-meta'};
    if (supported.length) return {effort: pickDefaultFromSupported(supported), reason: 'default-high', source: 'default'};
    return {effort: 'high', reason: 'default-high', source: 'default'};
}
