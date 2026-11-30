import test from 'node:test';
import assert from 'node:assert/strict';
import {
    recallStrategy,
    rememberStrategy,
    forgetStrategy,
    recallStrategyByKey,
    rememberStrategyByKey,
    strategyKeyAnchor,
    clearStrategyMemory,
    STRATEGY
} from '../src/services/codebuddy/channel-strategy.js';

const UPSTREAM = 'https://copilot.tencent.com';
const DSH_SYS = 'You are an AI agent powered by DeepSeek Harness.';

function payloadWith(sys) {
    return {messages: [{role: 'system', content: sys}, {role: 'user', content: 'hi'}]};
}

test.beforeEach(() => clearStrategyMemory());

test('没记过时返回 null，走试错', () => {
    assert.equal(recallStrategy(payloadWith(DSH_SYS), UPSTREAM), null);
});

test('记住后能召回同一档位', () => {
    const p = payloadWith(DSH_SYS);
    rememberStrategy(p, UPSTREAM, STRATEGY.FOLD);
    assert.equal(recallStrategy(p, UPSTREAM), STRATEGY.FOLD);
});

test('同一 system 首句的不同请求命中同一记忆', () => {
    // 首句相同、后续上下文不同（工具列表/目录信息随对话变化），必须视为同一形态
    const a = payloadWith(`${DSH_SYS}\n\nRules A`);
    const b = payloadWith(`${DSH_SYS}\n\nRules B`);
    rememberStrategy(a, UPSTREAM, STRATEGY.STRIP);
    assert.equal(recallStrategy(b, UPSTREAM), STRATEGY.STRIP);
});

test('不同客户端形态互不干扰', () => {
    const dsh = payloadWith(DSH_SYS);
    const claude = payloadWith("You are Claude Code, Anthropic's official CLI for Claude.");
    rememberStrategy(dsh, UPSTREAM, STRATEGY.FOLD);
    assert.equal(recallStrategy(claude, UPSTREAM), null, '没记过的形态不该被带偏');
});

test('不同上游互不干扰', () => {
    const p = payloadWith(DSH_SYS);
    rememberStrategy(p, UPSTREAM, STRATEGY.FOLD);
    assert.equal(recallStrategy(p, 'https://www.codebuddy.ai'), null);
});

test('忘掉后回到试错', () => {
    const p = payloadWith(DSH_SYS);
    rememberStrategy(p, UPSTREAM, STRATEGY.FOLD);
    forgetStrategy(p, UPSTREAM);
    assert.equal(recallStrategy(p, UPSTREAM), null);
});

test('没有 system 消息时不记忆（没有可判定的首句）', () => {
    const p = {messages: [{role: 'user', content: 'hi'}]};
    rememberStrategy(p, UPSTREAM, STRATEGY.FOLD);
    assert.equal(recallStrategy(p, UPSTREAM), null);
});

test('数组形态 system 不误记（当前只处理字符串，保守跳过）', () => {
    const p = {messages: [{role: 'system', content: [{type: 'text', text: DSH_SYS}]}]};
    rememberStrategy(p, UPSTREAM, STRATEGY.FOLD);
    assert.equal(recallStrategy(p, UPSTREAM), null);
});

test('异常入参不抛错', () => {
    assert.doesNotThrow(() => rememberStrategy(null, UPSTREAM, STRATEGY.FOLD));
    assert.equal(recallStrategy(null, UPSTREAM), null);
    assert.equal(recallStrategy(undefined, UPSTREAM), null);
    assert.doesNotThrow(() => forgetStrategy({}, UPSTREAM));
});

test('记忆条目数有上限，长跑进程不会无限增长', () => {
    for (let i = 0; i < 250; i++) {
        rememberStrategy(payloadWith(`client-${i} ${DSH_SYS}`), UPSTREAM, STRATEGY.FOLD);
    }
    // 最早的一批应被淘汰
    assert.equal(recallStrategy(payloadWith('client-0 ' + DSH_SYS), UPSTREAM), null);
    // 最近的仍在
    assert.equal(recallStrategy(payloadWith('client-249 ' + DSH_SYS), UPSTREAM), STRATEGY.FOLD);
});

// ===== 显式键（改写前后必须用同一个键） =====

test('用改写前的锚点读取记忆，改写后仍能命中', () => {
    // 这是核心场景：剥离会删掉首句，写入时 payload 已变。
    // 调用方必须在改写前抓锚点，写入和读取都用它。
    const original = payloadWith(`${DSH_SYS}\n\nRules`);
    const anchor = strategyKeyAnchor(original);
    assert.ok(anchor.length > 0);

    rememberStrategyByKey(anchor, UPSTREAM, STRATEGY.STRIP);

    // 模拟剥离后的 payload：首句已变
    const stripped = payloadWith('Rules');
    // 直接用改写后的 payload 查会 miss —— 正因为如此才需要锚点
    assert.equal(recallStrategy(stripped, UPSTREAM), null);
    // 用锚点查才命中
    assert.equal(recallStrategyByKey(anchor, UPSTREAM), STRATEGY.STRIP);
});

test('锚点为空时不记忆也不召回', () => {
    const noSystem = {messages: [{role: 'user', content: 'hi'}]};
    assert.equal(strategyKeyAnchor(noSystem), '');
    assert.equal(recallStrategyByKey('', UPSTREAM), null);
    assert.doesNotThrow(() => rememberStrategyByKey('', UPSTREAM, STRATEGY.FOLD));
});

test('锚点只取首行：后续上下文变化不影响命中', () => {
    // 同一客户端每轮对话的上下文都不同，首行相同就该视为同一形态
    const a = strategyKeyAnchor(payloadWith(`${DSH_SYS}\n\nContext A`));
    const b = strategyKeyAnchor(payloadWith(`${DSH_SYS}\n\nContext B`));
    assert.equal(a, b);
});
