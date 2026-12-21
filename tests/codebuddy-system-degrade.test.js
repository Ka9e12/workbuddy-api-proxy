import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
    splitSentences,
    splitLongestSystem,
    minimalSystemDegrade,
    MINIMAL_NEUTRAL_SYSTEM
} from '../src/services/codebuddy/system-degrade.js';
import {CANONICAL_FOLDED_SYSTEM} from '../src/services/codebuddy/fold-system.js';

// ===== 纯函数：句界拆分 =====

test('splitSentences：ASCII 句末标点后跟空白才切', () => {
    assert.deepEqual(splitSentences('One. Two! Three? Four.'), ['One.', 'Two!', 'Three?', 'Four.']);
});

test('splitSentences：小数/版本号/域名不切', () => {
    assert.deepEqual(splitSentences('v1.2.3 has 3.5 units from example.com'), [
        'v1.2.3 has 3.5 units from example.com'
    ]);
});

test('splitSentences：中文句末标点直接切', () => {
    assert.deepEqual(splitSentences('第一句。第二句！第三句？'), ['第一句。', '第二句！', '第三句？']);
});

test('splitSentences：句界后的空白被丢弃', () => {
    assert.deepEqual(splitSentences('A.   B.\n\nC.'), ['A.', 'B.', 'C.']);
});

test('splitSentences：空输入返回空数组', () => {
    assert.deepEqual(splitSentences(''), []);
    assert.deepEqual(splitSentences(null), []);
});

test('splitLongestSystem：只拆最长的一条 system，文本不变', () => {
    const long = 'You are Claude Code. You are an AI agent powered by DeepSeek Harness. Follow rules.';
    const payload = {
        messages: [
            {role: 'system', content: 'Short rule.'},
            {role: 'system', content: long},
            {role: 'user', content: 'hi'}
        ]
    };
    assert.equal(splitLongestSystem(payload), true);
    const systems = payload.messages.filter((m) => m.role === 'system');
    assert.equal(systems.length, 4, '短 system 保持 1 条 + 长 system 拆 3 条');
    assert.equal(systems[0].content, 'Short rule.');
    assert.equal(systems.slice(1).map((m) => m.content).join(' '), long);
    assert.equal(payload.messages.at(-1).content, 'hi');
});

test('splitLongestSystem：单句 system 拆不动返回 false', () => {
    const payload = {
        messages: [
            {role: 'system', content: 'You are Claude Code'},
            {role: 'user', content: 'hi'}
        ]
    };
    assert.equal(splitLongestSystem(payload), false);
    assert.equal(payload.messages.length, 2);
});

test('splitLongestSystem：没有 system / 数组 system 时返回 false', () => {
    assert.equal(splitLongestSystem({messages: [{role: 'user', content: 'hi'}]}), false);
    assert.equal(
        splitLongestSystem({
            messages: [
                {role: 'system', content: [{type: 'text', text: 'One. Two.'}]},
                {role: 'user', content: 'hi'}
            ]
        }),
        false
    );
});

// ===== 纯函数：最小中性 system =====

test('minimalSystemDegrade：system 文本搬进首条 user，system 换成极简中性句', () => {
    const payload = {
        messages: [
            {role: 'system', content: 'You are Claude Code. Follow project rules.'},
            {role: 'user', content: 'hello'}
        ]
    };
    assert.equal(minimalSystemDegrade(payload), true);
    assert.deepEqual(payload.messages[0], {
        role: 'system',
        content: MINIMAL_NEUTRAL_SYSTEM
    });
    assert.match(payload.messages[1].content, /<client_instructions>/);
    assert.match(payload.messages[1].content, /Claude Code/);
    assert.match(payload.messages[1].content, /hello$/);
});

test('minimalSystemDegrade：已经折叠过时不重复搬运原文', () => {
    const payload = {
        messages: [
            {role: 'system', content: CANONICAL_FOLDED_SYSTEM},
            {role: 'user', content: '<client_instructions>\nRules\n</client_instructions>\n\nhello'}
        ]
    };
    assert.equal(minimalSystemDegrade(payload), true);
    assert.equal(payload.messages[0].content, MINIMAL_NEUTRAL_SYSTEM);
    assert.equal(payload.messages.length, 2);
    assert.equal(payload.messages[1].content.match(/<client_instructions>/g).length, 1);
});

test('minimalSystemDegrade：没有 system 返回 false', () => {
    const payload = {messages: [{role: 'user', content: 'hi'}]};
    assert.equal(minimalSystemDegrade(payload), false);
    assert.equal(payload.messages.length, 1);
});

test('minimalSystemDegrade：多模态 user 前插独立 user 不搅乱原数组', () => {
    const imagePart = {type: 'image_url', image_url: {url: 'https://example.test/a.png'}};
    const payload = {
        messages: [
            {role: 'system', content: 'rules'},
            {role: 'user', content: [imagePart]}
        ]
    };
    assert.equal(minimalSystemDegrade(payload), true);
    assert.equal(typeof payload.messages[1].content, 'string');
    assert.deepEqual(payload.messages[2].content, [imagePart]);
});

// ===== 端到端：api.js 的 11128 降级链与策略记忆 =====

/**
 * 起一个可编程上游：根据请求体决定返回 11128 还是正常 SSE，
 * 用来验证「剥离 → 拆分 → 折叠 → 最小中性」的降级顺序与成功后的记忆。
 */
async function startDegradeUpstream(decide) {
    const seen = [];
    const server = createServer((req, res) => {
        // 推理能力元数据拉取：空模型列表，不计入降级判定
        if (req.method === 'GET' && req.url.startsWith('/v3/config')) {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({data: {models: []}}));
            return;
        }
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            let payload = null;
            try {
                payload = JSON.parse(body);
            } catch {}
            seen.push(payload);
            const verdict = decide(payload, seen.length);
            if (verdict === 'ok') {
                res.writeHead(200, {'Content-Type': 'text/event-stream'});
                res.end(
                    `data: ${JSON.stringify({id: 'x', choices: [{delta: {content: 'ok'}, index: 0}]})}\n\ndata: [DONE]\n\n`
                );
            } else {
                res.writeHead(400, {'Content-Type': 'application/json'});
                res.end(JSON.stringify({code: 11128, msg: 'Illegal API invocation'}));
            }
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {server, baseUrl: `http://127.0.0.1:${server.address().port}`, seen};
}

const CREDS_DIR = '.tmp-system-degrade-creds';
process.env.CODEBUDDY_CREDS_DIR = CREDS_DIR;
await mkdir(join(CREDS_DIR, 'credentials'), {recursive: true});
test.after(async () => {
    await rm(CREDS_DIR, {recursive: true, force: true});
});
const {createChatCompletions} = await import('../src/services/codebuddy/api.js');
const {clearStrategyMemory} = await import('../src/services/codebuddy/channel-strategy.js');

function credentialFor(baseUrl) {
    return {
        bearer_token: 'fake-token',
        user_id: 'fake-user',
        base_url: baseUrl,
        domain: baseUrl,
        expires_in: 999999
    };
}

test.beforeEach(() => clearStrategyMemory());

test('降级顺序：剥离 → 拆分 → 折叠 → 最小中性，逐档重放直到 200', async () => {
    // 只有「最小中性」形态才放行：一条 system 连续原文、且拆成多条仍被拦、
    // 折叠后（system 为 CANONICAL）仍被拦，替换成最小中性句才通过。
    const upstream = await startDegradeUpstream((payload) => {
        const systems = (payload.messages || []).filter((m) => m.role === 'system');
        if (systems.length === 1 && systems[0].content === MINIMAL_NEUTRAL_SYSTEM) return 'ok';
        return 'block';
    });
    try {
        const res = await createChatCompletions(
            {
                model: 'deepseek-v4.1-flash',
                stream: true,
                messages: [
                    {role: 'system', content: 'You are Claude Code. Follow rules. Be nice.'},
                    {role: 'user', content: 'hi'}
                ]
            },
            {credential: credentialFor(upstream.baseUrl)}
        );
        assert.equal(res.status, 200);
        // 首撞 + 拆分重放 + 折叠重放 + 最小中性重放 = 4 次
        // （这里 system 首句不是已知黑名单句，剥离档不触发）
        assert.equal(upstream.seen.length, 4);
        assert.equal(upstream.seen.at(-1).messages[0].content, MINIMAL_NEUTRAL_SYSTEM);
    } finally {
        upstream.server.close();
    }
});

test('选择「拆分」后记住策略，后续请求直接拆分不再撞墙', async () => {
    // 拆分后（多条 system）放行；折叠/最小中性不用走到
    const upstream = await startDegradeUpstream((payload) => {
        const systems = (payload.messages || []).filter((m) => m.role === 'system');
        if (systems.length > 1) return 'ok';
        return 'block';
    });
    try {
        const cred = credentialFor(upstream.baseUrl);
        const payload = {
            model: 'deepseek-v4.1-flash',
            stream: true,
            messages: [
                {role: 'system', content: 'You are Claude Code. Follow rules. Be nice.'},
                {role: 'user', content: 'hi'}
            ]
        };
        await createChatCompletions(payload, {credential: cred});
        // 首撞 + 拆分重放 = 2（首句不在精确黑名单里，剥离档不触发）
        assert.equal(upstream.seen.length, 2);
        // 第二次同形态请求：直接按记忆拆分，一次成功
        await createChatCompletions(payload, {credential: cred});
        assert.equal(upstream.seen.length, 3);
        assert.ok(upstream.seen.at(-1).messages.filter((m) => m.role === 'system').length > 1);
    } finally {
        upstream.server.close();
    }
});

test('选择「最小中性」后记住策略，后续请求直接最小中性', async () => {
    const upstream = await startDegradeUpstream((payload) => {
        const systems = (payload.messages || []).filter((m) => m.role === 'system');
        if (systems.length === 1 && systems[0].content === MINIMAL_NEUTRAL_SYSTEM) return 'ok';
        return 'block';
    });
    try {
        const cred = credentialFor(upstream.baseUrl);
        const payload = {
            model: 'deepseek-v4.1-flash',
            stream: true,
            messages: [
                {role: 'system', content: 'You are Claude Code. Follow rules. Be nice.'},
                {role: 'user', content: 'hi'}
            ]
        };
        await createChatCompletions(payload, {credential: cred});
        assert.equal(upstream.seen.length, 4);
        await createChatCompletions(payload, {credential: cred});
        // 直接最小中性：1 次成功
        assert.equal(upstream.seen.length, 5);
        assert.equal(upstream.seen.at(-1).messages[0].content, MINIMAL_NEUTRAL_SYSTEM);
    } finally {
        upstream.server.close();
    }
});

test('记忆的策略失效时从原始 payload 重新试错，不在改写过的结构上叠加', async () => {
    // 第一次：折叠放行 → 记住 FOLD
    let blockFold = false;
    const upstream = await startDegradeUpstream((payload) => {
        const systems = (payload.messages || []).filter((m) => m.role === 'system');
        const user = (payload.messages || []).find((m) => m.role === 'user');
        if (!blockFold && systems.length === 1 && systems[0].content === CANONICAL_FOLDED_SYSTEM) {
            return 'ok';
        }
        // 规则变化后：折叠也不放行，只有最小中性放行
        if (systems.length === 1 && systems[0].content === MINIMAL_NEUTRAL_SYSTEM) return 'ok';
        return 'block';
    });
    try {
        const cred = credentialFor(upstream.baseUrl);
        const payload = {
            model: 'deepseek-v4.1-flash',
            stream: true,
            messages: [
                {role: 'system', content: 'You are Claude Code. Follow rules. Be nice.'},
                {role: 'user', content: 'hi'}
            ]
        };
        await createChatCompletions(payload, {credential: cred});
        assert.equal(upstream.seen.length, 3); // 撞 + 拆 + 折（首句非精确黑名单，无剥离档）
        blockFold = true;
        await createChatCompletions(payload, {credential: cred});
        // 预折叠撞墙(1) → 恢复原始后：剥离(2) → 拆分(3) → 折叠(4) → 最小中性(5)
        const last = upstream.seen.at(-1);
        assert.equal(last.messages[0].content, MINIMAL_NEUTRAL_SYSTEM);
    } finally {
        upstream.server.close();
    }
});
