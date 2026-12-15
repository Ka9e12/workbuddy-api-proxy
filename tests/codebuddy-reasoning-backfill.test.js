import test from 'node:test';
import assert from 'node:assert/strict';
import {backfillReasoningContent, isDeepSeekFamily} from '../src/services/codebuddy/reasoning-backfill.js';

/** DeepSeek 系 assistant 历史 reasoning_content 回填 */

test('isDeepSeekFamily 只认 deepseek 系模型', () => {
    assert.equal(isDeepSeekFamily('deepseek-v4-flash'), true);
    assert.equal(isDeepSeekFamily('【deepseek】-v4.1-flash'), true);
    assert.equal(isDeepSeekFamily('gpt-4.1'), false);
    assert.equal(isDeepSeekFamily('kimi-k2.6'), false);
    assert.equal(isDeepSeekFamily(undefined), false);
});

test('DeepSeek：assistant 只有 reasoning 时互拷到 reasoning_content', () => {
    const payload = {
        model: 'deepseek-v4-flash',
        messages: [
            {role: 'user', content: 'hi'},
            {role: 'assistant', content: 'hello', reasoning: '思考过'}
        ]
    };
    const out = backfillReasoningContent(payload);
    assert.equal(out.changed, true);
    assert.equal(out.copied, 1);
    assert.equal(out.messages[1].reasoning_content, '思考过');
    assert.equal(out.messages[1].reasoning, '思考过', '原字段保留');
});

test('DeepSeek：assistant 两个字段都缺时补一个空格占位', () => {
    const payload = {
        model: 'deepseek-v4-flash',
        messages: [{role: 'assistant', content: 'hello'}]
    };
    const out = backfillReasoningContent(payload);
    assert.equal(out.changed, true);
    assert.equal(out.filled, 1);
    assert.equal(out.messages[0].reasoning_content, ' ');
});

test('DeepSeek：已有 reasoning_content 非空不覆盖', () => {
    const payload = {
        model: 'deepseek-v4-flash',
        messages: [
            {role: 'assistant', content: 'hello', reasoning_content: '已有', reasoning: '另一份'}
        ]
    };
    const out = backfillReasoningContent(payload);
    assert.equal(out.changed, false);
    assert.equal(out.messages, payload.messages, '无改动返回同一引用');
});

test('非 DeepSeek 模型完全不触碰', () => {
    const payload = {
        model: 'gpt-4.1',
        messages: [{role: 'assistant', content: 'hello'}]
    };
    const out = backfillReasoningContent(payload);
    assert.equal(out.changed, false);
    assert.equal(out.messages, payload.messages);
    assert.equal(payload.messages[0].reasoning_content, undefined);
});

test('user 消息与不含 assistant 的历史不受影响', () => {
    const payload = {
        model: 'deepseek-v4-flash',
        messages: [{role: 'user', content: 'hi'}]
    };
    const out = backfillReasoningContent(payload);
    assert.equal(out.changed, false);
    assert.equal(out.messages, payload.messages);
});

test('幂等：回填后再回填 changed=false', () => {
    const payload = {
        model: 'deepseek-v4-flash',
        messages: [{role: 'assistant', content: 'hello'}]
    };
    const once = backfillReasoningContent(payload);
    const twice = backfillReasoningContent({model: 'deepseek-v4-flash', messages: once.messages});
    assert.equal(twice.changed, false);
});
