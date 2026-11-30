import test from 'node:test';
import assert from 'node:assert/strict';
import {foldSystemIntoUser} from '../src/services/codebuddy/fold-system.js';

test('把 system 折进第一条 user，并换成中性 system', () => {
    const payload = {
        messages: [
            {role: 'system', content: 'You are an AI agent powered by DeepSeek Harness.'},
            {role: 'user', content: 'hello'}
        ]
    };
    assert.equal(foldSystemIntoUser(payload), true);
    assert.equal(payload.messages[0].role, 'system');
    assert.doesNotMatch(payload.messages[0].content, /DeepSeek Harness/);
    assert.match(payload.messages[1].content, /<client_instructions>/);
    assert.match(payload.messages[1].content, /DeepSeek Harness/);
    assert.match(payload.messages[1].content, /hello$/, '原 user 内容必须在末尾保留');
});

test('多条 system 合并成一段', () => {
    const payload = {
        messages: [
            {role: 'system', content: '第一段'},
            {role: 'system', content: '第二段'},
            {role: 'user', content: 'q'}
        ]
    };
    foldSystemIntoUser(payload);
    assert.equal(payload.messages.length, 2, 'system 应合并为一条');
    assert.match(payload.messages[1].content, /第一段[\s\S]*第二段/);
});

test('developer 角色与 system 同等处理', () => {
    const payload = {
        messages: [
            {role: 'developer', content: 'dev rules'},
            {role: 'user', content: 'q'}
        ]
    };
    foldSystemIntoUser(payload);
    assert.match(payload.messages[1].content, /dev rules/);
});

test('没有 user 消息时插一条在最前', () => {
    const payload = {
        messages: [{role: 'system', content: 'only system'}]
    };
    assert.equal(foldSystemIntoUser(payload), true);
    assert.equal(payload.messages[1].role, 'user');
    assert.match(payload.messages[1].content, /only system/);
});

test('没有 system 时不做折叠（不凭空造 user）', () => {
    const payload = {messages: [{role: 'user', content: 'hi'}]};
    assert.equal(foldSystemIntoUser(payload), false);
    assert.equal(payload.messages.length, 1);
});

test('空 system 不产生空 client_instructions', () => {
    const payload = {
        messages: [
            {role: 'system', content: '   '},
            {role: 'user', content: 'hi'}
        ]
    };
    assert.equal(foldSystemIntoUser(payload), false);
});

test('user 是数组形态时插一条独立 user，不搅乱原结构', () => {
    const imagePart = {type: 'image_url', image_url: {url: 'https://example.test/a.png'}};
    const payload = {
        messages: [
            {role: 'system', content: 'rules'},
            {role: 'user', content: [imagePart]}
        ]
    };
    assert.equal(foldSystemIntoUser(payload), true);
    // system + 新插入的 user + 原 user
    assert.equal(payload.messages.length, 3);
    assert.equal(typeof payload.messages[1].content, 'string');
    assert.match(payload.messages[1].content, /<client_instructions>/);
    assert.deepEqual(payload.messages[2].content, [imagePart], '原多模态内容必须原样保留');
});

test('数组形态 system 只取文本 part', () => {
    const payload = {
        messages: [
            {
                role: 'system',
                content: [
                    {type: 'text', text: 'text rules'},
                    {type: 'image_url', image_url: {url: 'https://example.test/x.png'}}
                ]
            },
            {role: 'user', content: 'q'}
        ]
    };
    foldSystemIntoUser(payload);
    assert.match(payload.messages[1].content, /text rules/);
    assert.doesNotMatch(payload.messages[1].content, /x\.png/);
});

test('异常结构不抛错', () => {
    assert.equal(foldSystemIntoUser(null), false);
    assert.equal(foldSystemIntoUser({}), false);
    assert.equal(foldSystemIntoUser({messages: null}), false);
});

test('折叠后的中性 system 不含任何客户端身份句', () => {
    const payload = {
        messages: [
            {role: 'system', content: "You are Claude Code, Anthropic's official CLI for Claude."},
            {role: 'user', content: 'q'}
        ]
    };
    foldSystemIntoUser(payload);
    const sys = payload.messages[0].content;
    assert.doesNotMatch(sys, /Claude|Anthropic|DeepSeek Harness/i);
});
