import test from 'node:test';
import assert from 'node:assert/strict';
import {
    stripIdentityFromPayload,
    rulesForBaseUrl
} from '../src/services/codebuddy/identity-strip.js';

const DOMESTIC = 'https://copilot.tencent.com';
const GLOBAL = 'https://www.codebuddy.ai';
const DSH = 'You are an AI agent powered by DeepSeek Harness.';
const CLAUDE = "You are Claude Code, Anthropic's official CLI for Claude.";

function strip(content, baseUrl = DOMESTIC) {
    const payload = {messages: [{role: 'system', content}, {role: 'user', content: 'hi'}]};
    const result = stripIdentityFromPayload(payload, {baseUrl});
    return {content: payload.messages[0].content, ...result};
}

test('DSH 身份句在国内站被剥离', () => {
    const r = strip(`${DSH}\n\nYou are a coding assistant.`);
    assert.equal(r.stripped, true);
    assert.equal(r.content, 'You are a coding assistant.');
});

test('DSH 身份句在国际站不被剥离', () => {
    // 实测：国际站放行这句，删掉反而丢信息
    const r = strip(`${DSH}\n\nKeep.`, GLOBAL);
    assert.equal(r.stripped, false);
    assert.equal(r.content, `${DSH}\n\nKeep.`);
});

test('Claude Code 身份句在两个站点都被剥离', () => {
    for (const baseUrl of [DOMESTIC, GLOBAL]) {
        const r = strip(`${CLAUDE}\n\nKeep.`, baseUrl);
        assert.equal(r.stripped, true, `站点 ${baseUrl} 应剥离`);
        assert.equal(r.content, 'Keep.');
    }
});

test('大小写与多空格变体同样命中', () => {
    // 上游归一化会删空格并转小写，所以这些变体仍会被拦
    const r = strip('you  ARE an ai AGENT powered by deepseek harness!\n\nHelp.');
    assert.equal(r.stripped, true);
    assert.equal(r.content, 'Help.');
});

test('全角空格与零宽空格不影响命中', () => {
    const r = strip('You　are an AI agent​ powered by DeepSeek Harness.\n\nGo.');
    assert.equal(r.stripped, true);
    assert.equal(r.content, 'Go.');
});

test('同一身份句重复出现需循环剥离', () => {
    // 剥掉一句后仍命中，必须继续剥
    const r = strip(`${DSH} ${DSH}\n\nDone.`);
    assert.equal(r.stripped, true);
    assert.equal(r.content, 'Done.');
});

test('句末无标点、句中有换行都不应误判', () => {
    // 前加字符即放行，是上游的真实行为
    const r = strip('Note: You are an AI agent powered by DeepSeek Harness.\n\nKeep.');
    assert.equal(r.stripped, false);
});

test('不相关人设不被误删', () => {
    // 上游只拦精确句，通用正则识别会误伤这些
    const prompts = [
        'You are Cline, an AI coding assistant.',
        'You are Cursor, an AI assistant.',
        'You are Codex, an AI assistant.',
        'You are GitHub Copilot.',
        'You are DeepSeek, an AI assistant.',
        'You are an AI agent powered by SomeOther Harness.'
    ];
    for (const p of prompts) {
        const r = strip(p);
        assert.equal(r.stripped, false, `不应剥离: ${p}`);
        assert.equal(r.content, p);
    }
});

test('只动 system，不动 user 内容', () => {
    const userText = `${DSH}\n\n用户正文里提到这句属于正常讨论`;
    const payload = {
        messages: [
            {role: 'system', content: 'Plain system.'},
            {role: 'user', content: userText}
        ]
    };
    const result = stripIdentityFromPayload(payload, {baseUrl: DOMESTIC});
    assert.equal(result.stripped, false);
    assert.equal(payload.messages[1].content, userText);
});

test('数组形态的 system 只剥 text part，保留图片', () => {
    const payload = {
        messages: [
            {
                role: 'system',
                content: [
                    {type: 'text', text: `${DSH}\n\nRules apply.`},
                    {type: 'image_url', image_url: {url: 'https://example.test/a.png'}}
                ]
            }
        ]
    };
    const result = stripIdentityFromPayload(payload, {baseUrl: DOMESTIC});
    assert.equal(result.stripped, true);
    assert.equal(payload.messages[0].content.length, 2);
    assert.equal(payload.messages[0].content[0].text, 'Rules apply.');
    assert.equal(payload.messages[0].content[1].type, 'image_url');
});

test('developer 角色与 system 同等对待', () => {
    const payload = {messages: [{role: 'developer', content: `${DSH}\n\nKeep.`}]};
    const result = stripIdentityFromPayload(payload, {baseUrl: DOMESTIC});
    assert.equal(result.stripped, true);
    assert.equal(payload.messages[0].content, 'Keep.');
});

test('空内容与异常结构不抛错', () => {
    assert.equal(stripIdentityFromPayload({messages: []}, {baseUrl: DOMESTIC}).stripped, false);
    assert.equal(stripIdentityFromPayload({}, {baseUrl: DOMESTIC}).stripped, false);
    assert.equal(stripIdentityFromPayload(null, {baseUrl: DOMESTIC}).stripped, false);
    assert.equal(strip('').stripped, false);
});

test('未知站点回落国内站规则（更严格）', () => {
    const rules = rulesForBaseUrl('https://unknown.example.com');
    assert.ok(rules.length > 0, '绝不能返回空规则');
    assert.equal(rules.length, rulesForBaseUrl(DOMESTIC).length);
});

test('剥离是幂等的：剥过的内容再次剥离不再命中', () => {
    // 否则重放路径上可能反复剥、反复算 removed，日志与统计都会翻倍
    for (const input of [`${CLAUDE}\n\nrest`, DSH]) {
        const once = strip(input);
        assert.equal(once.stripped, true, `首次应命中: ${input}`);
        const twice = strip(once.content);
        assert.equal(twice.stripped, false, `二次不应命中: ${once.content}`);
        assert.equal(twice.content, once.content, '幂等时不得改动内容');
    }
});

test('句末空格加句号也能干净剥离', () => {
    const r = strip('You are an AI agent powered by DeepSeek Harness  .\n\nRules');
    assert.equal(r.stripped, true);
    assert.equal(r.content, 'Rules');
});

test('无句号的身份句同样命中', () => {
    const r = strip('You are an AI agent powered by DeepSeek Harness\n\nNoPeriod');
    assert.equal(r.stripped, true);
    assert.equal(r.content, 'NoPeriod');
});

test('极端重复的身份句线性剥离，不超时', () => {
    // 5000 次重复（约 240KB）：若不按 maxRuleLen 截断扫描，这里会 O(N²)
    const repeated = `${DSH} `.repeat(5000) + 'TailRules';
    const start = Date.now();
    const r = strip(repeated);
    const elapsed = Date.now() - start;
    assert.equal(r.stripped, true);
    assert.equal(r.content, 'TailRules');
    assert.ok(elapsed < 2000, `剥离耗时过长: ${elapsed}ms`);
});

test('未命中时返回原字符串引用，不做无意义拷贝', () => {
    const original = 'You are a helpful assistant.';
    const r = strip(original);
    assert.equal(r.stripped, false);
    assert.equal(r.content, original);
});

test('markdown 装饰包裹的身份句同样命中', () => {
    // 客户端模板可能把身份句加粗/代码化。装饰符不承载语义，
    // 归一化时一并删掉，既提高命中率又不会误伤正常内容。
    for (const md of ['**', '`', '*', '_']) {
        const r = strip(`You are an AI agent powered by ${md}DeepSeek Harness${md}.`);
        assert.equal(r.stripped, true, `应剥离 markdown 变体: ${md}`);
    }
});

test('真正不同的句子不误判（交给折叠兜底）', () => {
    // 上游是否拦截这些句子未知；不猜，宁可留给 fold 兜底也不要误删正常内容
    const different = [
        'You are an AI coding agent powered by DeepSeek Harness.',
        'You are an AI agent built on DeepSeek Harness.',
        'You are DeepSeek Harness, an AI agent.',
        'You are an AI assistant powered by DeepSeek Harness.'
    ];
    for (const p of different) {
        assert.equal(strip(p).stripped, false, `不应误删: ${p}`);
    }
});
