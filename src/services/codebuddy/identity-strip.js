/**
 * 上游 11128 身份句剥离
 * @module services/codebuddy/identity-strip
 *
 * 背景
 * ----
 * 上游 CodeBuddy（copilot.tencent.com）对 system 内容做一次「精确整句」黑名单扫描，
 * 命中即回 400 + code 11128 "Illegal API invocation from an unapproved channel"。
 *
 * 这不是关键词过滤，也不是请求头/长度问题。实测判定模型：
 *
 *   对每条 system 消息：
 *     归一化 = 删除空格类码位 + 转小写
 *     命中   = 归一化后以某条黑名单串开头（HasPrefix）
 *
 * 实测要点：
 *   - 只有「开头」才拦：前加任意字符放行，夹在中间放行
 *   - 句末标点（. ! ?）有容差，仍然拦
 *   - 大小写、连续空格、NBSP/全角空格/零宽空格/BOM 都被归一化掉
 *   - 只扫 system，不扫 user
 *   - 需要循环剥离：同句拼接两次时，剥一句仍拦
 *
 * 站点差异（实测）：
 *   - Claude Code 整句：国内站与海外站都拦
 *   - DeepSeek Harness 身份句：仅国内站拦，海外站放行
 *
 * 为什么不通用识别：实测 "You are Cline, ..."、"You are Cursor, ..."、
 * "You are Codex, ..."、"You are GitHub Copilot, ..."、
 * "You are an AI agent powered by X Harness." 全部放行。
 * 黑名单只有精确句，没有类别特征 —— 通用正则只会误删正常人设。
 */

/**
 * 各站点的身份句黑名单（归一化形态：已删空格 + 全小写）。
 *
 * 维护方式：上游新增黑名单句时，在此追加对应站点的归一化串。
 * 生成归一化串：把原句转小写、删掉全部空格类码位。
 */
const BLOCKED_IDENTITY_PREFIXES = {
    domestic: [
        "youareclaudecode,anthropic'sofficialcliforclaude",
        'youareanaiagentpoweredbydeepseekharness'
    ],
    global: [
        "youareclaudecode,anthropic'sofficialcliforclaude"
    ]
};

/**
 * 归一化时一并删除的 markdown 装饰符。
 *
 * 为什么需要：客户端模板不一定发纯文本。同一句「You are an AI agent powered by
 * DeepSeek Harness.」被加粗/斜体/代码化后，上游的归一化不会删这些符号，
 * 所以上游可能不拦它 —— 但我们不该依赖这一点：上游规则随时会扩展，
 * 而多删这几个纯装饰符号几乎不可能误伤正常内容（它们不承载语义）。
 */
const MARKDOWN_DECORATORS = new Set([
    0x002a, // *
    0x005f, // _
    0x0060, // `
    0x005e, // ^
    0x007e // ~
]);

/**
 * 上游归一化时会删除的空格类码位（实弹枚举，不是 unicode.IsSpace）。
 *
 * 特别注意：TAB/LF/CR 属于「保留」，与常见语言库的 IsSpace 不同。
 * 这些字符的变体上游本来就不拦，所以漏处理没有风险。
 */
const NORMALIZED_SPACES = new Set([
    0x0020, // SPACE
    0x00a0, // NO-BREAK SPACE
    0x00ad, // SOFT HYPHEN
    0x2000, // EN QUAD
    0x2002, // EN SPACE
    0x2003, // EM SPACE
    0x2007, // FIGURE SPACE
    0x2009, // THIN SPACE
    0x200a, // HAIR SPACE
    0x200b, // ZERO WIDTH SPACE
    0x200c, // ZERO WIDTH NON-JOINER
    0x200d, // ZERO WIDTH JOINER
    0x202f, // NARROW NO-BREAK SPACE
    0x205f, // MEDIUM MATHEMATICAL SPACE
    0x3000, // IDEOGRAPHIC SPACE
    0xfeff // ZERO WIDTH NO-BREAK SPACE / BOM
]);

/**
 * 剥离后会跳过的空白（含换行）。
 *
 * 这里的语义是「删掉句子后清理分隔符」，与上游归一化的字符集是两件事，
 * 所以用更宽的白名单。
 */
const TRIMMABLE_SPACES = new Set([
    0x0020, 0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0085, 0x00a0,
    0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
    0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f,
    0x3000, 0xfeff
]);

function isNormalizedSpace(code) {
    return NORMALIZED_SPACES.has(code);
}

function isTrimmableSpace(code) {
    return TRIMMABLE_SPACES.has(code);
}

/**
 * 归一化：删除空格类码位与 markdown 装饰符，并转小写。
 *
 * 同时返回「归一化串每个字节 → 原串 byte 偏移」的映射。
 * 映射是必需的：原串可能含中文等多字节字符，只有映射回真实偏移
 * 才能精确切掉前缀，而不是按字符数估算。
 *
 * @param {string} s
 * @param {number} maxNormBytes - 只扫描判定所需的最少字节，避免超长 system 上的全文扫描
 * @returns {{norm: string, offsets: number[]}}
 */
function scanNormalize(s, maxNormBytes) {
    const norm = [];
    const offsets = [];
    let i = 0;
    while (i < s.length && norm.length < maxNormBytes) {
        const code = s.codePointAt(i);
        const size = code > 0xffff ? 2 : 1;
        if (isNormalizedSpace(code) || MARKDOWN_DECORATORS.has(code)) {
            i += size;
            continue;
        }
        const lower = String.fromCodePoint(code).toLowerCase();
        for (let k = 0; k < lower.length; k++) {
            norm.push(lower[k]);
            offsets.push(i);
        }
        i += size;
    }
    return {norm: norm.join(''), offsets};
}

/**
 * 若内容开头命中黑名单，返回切掉该句后的剩余内容。
 *
 * @param {string} s
 * @param {string[]} rules - 归一化形态的黑名单
 * @returns {{rest: string, cut: boolean}}
 */
function cutBlockedPrefix(s, rules) {
    if (!s || !rules.length) return {rest: s, cut: false};

    let maxRuleLen = 0;
    for (const rule of rules) {
        if (rule.length > maxRuleLen) maxRuleLen = rule.length;
    }
    if (!maxRuleLen) return {rest: s, cut: false};

    const {norm, offsets} = scanNormalize(s, maxRuleLen);
    if (!norm || offsets.length !== norm.length) return {rest: s, cut: false};

    for (const rule of rules) {
        if (!rule || !norm.startsWith(rule)) continue;

        // 规则最后一个字节对应的原串字符起点
        const last = offsets[rule.length - 1];
        const lastCode = s.codePointAt(last);
        let end = last + (lastCode > 0xffff ? 2 : 1);

        // 跳过句内空白（不跨换行，避免吞掉下一段首字符）
        while (end < s.length) {
            const code = s.codePointAt(end);
            if (!isNormalizedSpace(code)) break;
            end += code > 0xffff ? 2 : 1;
        }
        // 吃掉一个句末标点：实测 . ! ? 都不影响命中
        if (end < s.length && '.!?'.includes(s[end])) end++;
        // 跳过后续空白（含换行），其余内容原样保留
        while (end < s.length) {
            const code = s.codePointAt(end);
            if (!isTrimmableSpace(code)) break;
            end += code > 0xffff ? 2 : 1;
        }
        return {rest: s.slice(end), cut: true};
    }
    return {rest: s, cut: false};
}

/**
 * 循环剥离内容开头命中的身份句。
 *
 * 循环是必需的：实测 "A. A."（同句拼接两次）剥掉一句后仍命中。
 *
 * @param {string} s
 * @param {string[]} rules
 * @returns {{text: string, removed: number}}
 */
function stripBlockedIdentity(s, rules) {
    if (!s || !rules.length) return {text: s, removed: 0};
    const original = s;
    let current = s;
    while (current) {
        const {rest, cut} = cutBlockedPrefix(current, rules);
        if (!cut) break;
        current = rest;
    }
    return {text: current, removed: original.length - current.length};
}

/**
 * 判定站点：只有国际站放行 DSH 身份句。
 *
 * 注意与 isPersonalHost 的区别：那个判断的是「个人站 vs 企业站」，
 * 国际站和企业站都可能落在 personal 之内，混用会在企业站上误剥。
 * 这里只关心「国内区 vs 海外区」这一维。
 */
function isGlobalBaseUrl(baseUrl) {
    try {
        const host = new URL(baseUrl).host.toLowerCase();
        return host === 'www.codebuddy.ai' || host === 'codebuddy.ai';
    } catch {
        // 解析失败按国内站处理：多剥一句的代价远小于漏剥导致整条请求被拒
        return false;
    }
}

/**
 * 返回该站点要用的黑名单。
 *
 * 设计取舍（重要）：永远返回该站点的**全量**黑名单，不做「按客户端只剥它那条」的减法。
 * 客户端识别依赖请求头，这些信号可能缺失或被伪造；一旦识别失败就等于漏剥，
 * 请求仍会被 11128 拒收。客户端类型只用于日志观测，不参与剥离决策。
 *
 * 未知站点回落 global，且绝不返回空规则 —— 空规则等于静默关闭剥离。
 *
 * @param {string} baseUrl
 * @returns {string[]}
 */
export function rulesForBaseUrl(baseUrl) {
    const key = isGlobalBaseUrl(baseUrl) ? 'global' : 'domestic';
    return BLOCKED_IDENTITY_PREFIXES[key];
}

/**
 * 对一条消息的 content 做剥离。
 *
 * 支持 string 与数组两种形态；数组只动 type 为 text 的 part，
 * 保留数组长度与图片等非文本 part。
 *
 * @param {*} content
 * @param {string[]} rules
 * @returns {{content: *, removed: number}}
 */
function stripContent(content, rules) {
    if (typeof content === 'string') {
        const {text, removed} = stripBlockedIdentity(content, rules);
        return {content: text, removed};
    }

    if (Array.isArray(content)) {
        let removed = 0;
        let changed = false;
        const out = content.map((part) => {
            if (!part || typeof part !== 'object') return part;
            if (part.type && part.type !== 'text') return part; // 图片等非文本 part 不动
            if (typeof part.text !== 'string') return part;
            const {text, removed: r} = stripBlockedIdentity(part.text, rules);
            if (!r) return part;
            removed += r;
            changed = true;
            return {...part, text};
        });
        return {content: changed ? out : content, removed};
    }

    return {content, removed: 0};
}

/**
 * 从请求体里剥离所有 system 消息开头的身份句。
 *
 * 只动 system（以及被归一成 system 的 developer），不动 user/assistant/tool ——
 * 用户内容里出现这些句子是正常讨论，改它反而扭曲意图。
 *
 * @param {Object} payload - OpenAI 格式请求体（原地修改）
 * @param {Object} options
 * @param {string} options.baseUrl - 上游地址，用于判定站点
 * @param {Function} [options.onStrip] - 发生剥离时回调 (messageIndex, removedBytes)
 * @returns {{stripped: boolean, bytes: number}}
 */
export function stripIdentityFromPayload(payload, {baseUrl, onStrip} = {}) {
    if (!payload || !Array.isArray(payload.messages)) {
        return {stripped: false, bytes: 0};
    }
    const rules = rulesForBaseUrl(baseUrl);
    if (!rules.length) return {stripped: false, bytes: 0};

    let totalRemoved = 0;
    for (let i = 0; i < payload.messages.length; i++) {
        const msg = payload.messages[i];
        if (!msg || (msg.role !== 'system' && msg.role !== 'developer')) continue;

        const {content, removed} = stripContent(msg.content, rules);
        if (!removed) continue;

        msg.content = content;
        totalRemoved += removed;
        if (typeof onStrip === 'function') onStrip(i, removed);
    }

    return {stripped: totalRemoved > 0, bytes: totalRemoved};
}
