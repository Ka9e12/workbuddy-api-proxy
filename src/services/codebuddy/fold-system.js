/**
 * 折叠降级：把 system 内容挪进 user
 * @module services/codebuddy/fold-system
 *
 * 背景
 * ----
 * 上游 11128 只扫 system 里的「竞品 CLI 身份句」。把 system 内容挪到 user 里，
 * 上游就扫不到了 —— 这是不依赖具体句子的通用兜底，用于黑名单还没收录的新句子。
 *
 * 与 identity-strip 的分工：
 *   - identity-strip 是「精准手术」，只删那一句，system 其余内容与优先级保留，代价最小。
 *   - fold-system 是「大范围迁移」，整条 system 挪进 user，system 优先级丢失，代价较大。
 *
 * 所以正常路径先用 identity-strip，它没剥出东西（黑名单未收录）才用这个兜底。
 */

/**
 * 折叠后替换上去的中性 system。
 *
 * 必须是一句无害的通用文案：既不能含任何客户端身份声明（否则又被扫），
 * 也不要写除此之外的内容 —— 真正的指令已经挪进 user 的 <client_instructions>。
 */
export const CANONICAL_FOLDED_SYSTEM = 'You are a helpful coding assistant.';

/**
 * 把数组形态的 content 拍平成纯文本。
 *
 * 只取文本 part：图片等在折叠后仍留在原 user 消息里，不需要搬进 system 文案。
 */
function flattenContentText(content) {
    if (!Array.isArray(content)) return '';
    return content
        .filter((p) => p && typeof p === 'object' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');
}

/**
 * 取出消息的纯文本表示，用于折叠。
 */
function messageText(msg) {
    if (!msg) return '';
    if (typeof msg.content === 'string') return msg.content;
    return flattenContentText(msg.content);
}

/**
 * 折叠降级：把 system/developer 内容挪进第一条 user 的 <client_instructions>，
 * system 换成一句中性文案。
 *
 * 就地修改 payload，返回是否真的发生了折叠。
 *
 * 返回 false 的两种情况都有意义：
 *   - 没有 system 可折：说明 11128 另有原因，凭空造一条 user 只会污染请求
 *   - system 全是空白：折一个空的 client_instructions 没有意义
 *
 * @param {Object} payload - OpenAI 格式请求体（原地修改）
 * @returns {boolean}
 */
export function foldSystemIntoUser(payload) {
    if (!payload || !Array.isArray(payload.messages)) return false;

    const instructions = [];
    const rest = [];
    for (const msg of payload.messages) {
        if (msg && (msg.role === 'system' || msg.role === 'developer')) {
            const text = messageText(msg);
            if (text && text.trim()) instructions.push(text.trim());
            continue;
        }
        rest.push(msg);
    }

    if (!instructions.length) return false;

    const wrapped = `<client_instructions>\n${instructions.join('\n\n')}\n</client_instructions>`;
    const firstUserIndex = rest.findIndex((m) => m && m.role === 'user');

    if (firstUserIndex >= 0 && typeof rest[firstUserIndex].content === 'string') {
        // 合并进已有 user：消息条数不变，对前缀缓存影响最小
        rest[firstUserIndex].content = `${wrapped}\n\n${rest[firstUserIndex].content}`;
    } else if (firstUserIndex >= 0) {
        // user 是数组形态（多模态）：在它前面插一条纯文本 user，
        // 不去动原数组结构，避免把图片 part 搅乱
        rest.splice(firstUserIndex, 0, {role: 'user', content: wrapped});
    } else {
        rest.unshift({role: 'user', content: wrapped});
    }

    payload.messages = [{role: 'system', content: CANONICAL_FOLDED_SYSTEM}, ...rest];
    return true;
}
