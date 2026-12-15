/**
 * 11128 第三档降级：句界拆分 + 最小中性 system
 * @module services/codebuddy/system-degrade
 *
 * 背景
 * ----
 * 前两档（identity-strip 精确剥离、fold-system 整条搬进 user）都失败后，
 * 说明上游的拦截特征已经超出「已知身份句」的范围。参考 workbuddy2api-panel
 * 的实测结论，上游按「连续原文」匹配指纹，句界一断就失配，且文本一个字都不改、
 * 承载通道仍是 system —— 模型的指令优先级不受损。
 *
 * 所以第三档分两步，从代价小到代价大：
 *   ③a 句界拆分：把最长的一条 system 按句末标点拆成多条 system 消息，文本不变。
 *   ③b 最小中性：原 system 文本搬进首条 user，system 换成极简中性文案。
 *
 * 为什么需要 ③b：黑名单句可能随上游更新，拆分也拦不住时，只有不依赖具体句子的
 * 中性兜底能救回请求；代价是 system 优先级丢失，但比整条请求失败好。
 */

import {CANONICAL_FOLDED_SYSTEM} from './fold-system.js';

/** 第三档最小中性 system：比折叠档的中性句更短，不含任何客户端身份特征 */
export const MINIMAL_NEUTRAL_SYSTEM = 'You are a helpful assistant.';

/**
 * 按句末标点切分，保留标点；句界后的空白丢弃（消息边界本身就是分隔）。
 *
 * 只认「标点 + 空白」作为句界（ASCII），中文句末标点（。！？）后通常没有空白，
 * 直接切。宁可多切一刀，也不漏切 —— 少切一刀才会让指纹继续命中。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function splitSentences(text) {
    if (typeof text !== 'string' || !text) return [];
    const out = [];
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        let isBoundary = false;
        if (ch === '.' || ch === '!' || ch === '?') {
            // 后面紧跟空白才算句界（"3.5" / "v1.2.3" / "example.com" 不切）
            const next = text[i + 1];
            isBoundary = next === ' ' || next === '\n' || next === '\t' || next === '\r';
        } else if (ch === '。' || ch === '！' || ch === '？') {
            isBoundary = true;
        }
        if (!isBoundary) continue;
        const seg = text.slice(start, i + 1).trim();
        if (seg) out.push(seg);
        start = i + 1;
    }
    const tail = text.slice(start).trim();
    if (tail) out.push(tail);
    return out;
}

/**
 * 把最长的一条 system/developer 消息按句界拆成多条 system 消息。
 *
 * 文本逐字不改、承载通道仍是 system；只拆最长的一条（短 system 拆开会把一句
 * 指令切成两半）。切不出 ≥2 段时返回 false，交给调用方走下一层。
 *
 * @param {Object} payload - OpenAI 格式请求体（原地修改）
 * @returns {boolean}
 */
export function splitLongestSystem(payload) {
    if (!payload || !Array.isArray(payload.messages)) return false;

    let best = -1;
    let bestLen = 0;
    for (let i = 0; i < payload.messages.length; i++) {
        const m = payload.messages[i];
        if (!m || (m.role !== 'system' && m.role !== 'developer')) continue;
        if (typeof m.content !== 'string') continue;
        if (m.content.length <= bestLen) continue;
        best = i;
        bestLen = m.content.length;
    }
    if (best < 0) return false;

    const parts = splitSentences(payload.messages[best].content);
    if (parts.length < 2) return false;

    const rebuilt = payload.messages.slice(0, best);
    for (const part of parts) {
        rebuilt.push({role: 'system', content: part});
    }
    rebuilt.push(...payload.messages.slice(best + 1));
    payload.messages = rebuilt;
    return true;
}

/**
 * 最小中性 system 降级：把 system/developer 文本搬进首条 user 的
 * <client_instructions>，system 换成极简中性文案。
 *
 * 已经折叠过（system 就是 CANONICAL_FOLDED_SYSTEM 且原文已在 user）时不重复搬运，
 * 只把 system 换成更短的中性句。
 *
 * @param {Object} payload - OpenAI 格式请求体（原地修改）
 * @returns {boolean}
 */
export function minimalSystemDegrade(payload) {
    if (!payload || !Array.isArray(payload.messages)) return false;

    const instructions = [];
    const rest = [];
    for (const msg of payload.messages) {
        if (msg && (msg.role === 'system' || msg.role === 'developer')) {
            const text = typeof msg.content === 'string'
                ? msg.content
                : Array.isArray(msg.content)
                    ? msg.content
                        .filter((p) => p && typeof p === 'object' && typeof p.text === 'string')
                        .map((p) => p.text)
                        .join('\n')
                    : '';
            if (text && text.trim()) instructions.push(text.trim());
            continue;
        }
        rest.push(msg);
    }

    if (!instructions.length) return false;

    const alreadyFolded =
        instructions.length === 1 &&
        instructions[0] === CANONICAL_FOLDED_SYSTEM &&
        rest.some((m) => m && m.role === 'user' && typeof m.content === 'string' &&
            m.content.includes('<client_instructions>'));

    if (!alreadyFolded) {
        const wrapped = `<client_instructions>\n${instructions.join('\n\n')}\n</client_instructions>`;
        const firstUserIndex = rest.findIndex((m) => m && m.role === 'user');
        if (firstUserIndex >= 0 && typeof rest[firstUserIndex].content === 'string') {
            rest[firstUserIndex].content = `${wrapped}\n\n${rest[firstUserIndex].content}`;
        } else if (firstUserIndex >= 0) {
            rest.splice(firstUserIndex, 0, {role: 'user', content: wrapped});
        } else {
            rest.unshift({role: 'user', content: wrapped});
        }
    }

    payload.messages = [{role: 'system', content: MINIMAL_NEUTRAL_SYSTEM}, ...rest];
    return true;
}
