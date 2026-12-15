/**
 * DeepSeek 系模型的 assistant 历史推理内容回填
 *
 * DeepSeek 推理模型要求多轮对话里回传 assistant 的 reasoning_content，
 * 否则上游会报 400（"The reasoning_content field is missing"）。
 * 不同客户端对推理内容的落点不一致：
 *   - 有的放在 reasoning_content
 *   - 有的放在 reasoning（CodeBuddy 原生字段）
 * 这里只做最小补齐：reasoning_content 缺失/空串时，优先从 reasoning 互拷，
 * 两边都缺则补一个空格占位。非 DeepSeek 系模型完全不碰，保证零字节差异。
 *
 * @module services/codebuddy/reasoning-backfill
 */

const EMPTY_REASONING_PLACEHOLDER = ' ';

/**
 * 判断模型是否属于 DeepSeek 系（需要回填 reasoning_content）
 * @param {string} model
 * @returns {boolean}
 */
export function isDeepSeekFamily(model) {
    const id = String(model || '').toLowerCase();
    if (!id) return false;
    return id.includes('deepseek');
}

/**
 * 清理并回填 messages 里 assistant 的 reasoning_content
 *
 * 规则：
 * - 只改 DeepSeek 系模型；其余模型原样返回
 * - reasoning_content 已非空：不动
 * - reasoning_content 缺失/空串：reasoning 非空则互拷，否则补一个空格
 * - 未产生改动时返回原数组引用，不制造字节差异
 *
 * @param {Object} payload - OpenAI 格式请求体
 * @returns {{messages: Array, changed: boolean, copied: number, filled: number}}
 */
export function backfillReasoningContent(payload) {
    const messages = payload && payload.messages;
    if (!Array.isArray(messages) || !isDeepSeekFamily(payload.model)) {
        return {messages, changed: false, copied: 0, filled: 0};
    }

    let copied = 0;
    let filled = 0;

    const out = messages.map((msg) => {
        if (!msg || msg.role !== 'assistant') return msg;

        const current = msg.reasoning_content;
        if (typeof current === 'string' && current.length > 0) {
            return msg;
        }

        const fromReasoning = typeof msg.reasoning === 'string' && msg.reasoning.length > 0 ? msg.reasoning : null;
        let next;
        if (fromReasoning) {
            next = fromReasoning;
            copied++;
        } else {
            next = EMPTY_REASONING_PLACEHOLDER;
            filled++;
        }

        return {...msg, reasoning_content: next};
    });

    const changed = copied > 0 || filled > 0;
    return {messages: changed ? out : messages, changed, copied, filled};
}
