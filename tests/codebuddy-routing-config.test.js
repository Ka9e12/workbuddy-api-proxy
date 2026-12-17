import test from 'node:test';
import assert from 'node:assert/strict';
import {rm, mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

process.env.CODEBUDDY_CREDS_DIR = '.tmp-routing-config-creds';

const {
    getRoutingConfig,
    getAggregateModel,
    getAggregateCandidates,
    isAggregateEnabled,
    isAggregateModelName,
    setRoutingConfig,
    resetRoutingConfigCache,
    DEFAULT_ROUTING_CONFIG
} = await import('../src/services/codebuddy/routing-config.js');
const {CODEBUDDY_CREDS_DIR} = await import('../src/services/codebuddy/config.js');

test.before(async () => {
    await rm(CODEBUDDY_CREDS_DIR, {recursive: true, force: true});
    await mkdir(CODEBUDDY_CREDS_DIR, {recursive: true});
    resetRoutingConfigCache();
});

test.after(async () => {
    await rm(CODEBUDDY_CREDS_DIR, {recursive: true, force: true});
});

test('默认配置：聚合模型关闭，候选链为空', () => {
    resetRoutingConfigCache();
    assert.deepEqual(getRoutingConfig(), DEFAULT_ROUTING_CONFIG);
    assert.equal(isAggregateEnabled(), false);
    assert.equal(isAggregateModelName('auto-route'), false);
    assert.deepEqual(getAggregateCandidates(), []);
});

test('开启聚合模型后 auto-route 被识别为聚合模型', () => {
    const config = setRoutingConfig({aggregateEnabled: true});
    assert.equal(config.aggregateEnabled, true);
    assert.equal(getAggregateModel(), 'auto-route');
    assert.equal(isAggregateModelName('auto-route'), true);
    assert.equal(isAggregateModelName('auto'), false);
    assert.equal(isAggregateModelName('deepseek-v4'), false);
    resetRoutingConfigCache();
    assert.equal(isAggregateEnabled(), true);
});

test('候选链去重并过滤非法项，保持顺序', () => {
    const config = setRoutingConfig({
        aggregateCandidates: [
            {account: 'a.json', model: 'deepseek-v4'},
            {account: 'a.json', model: 'deepseek-v4'},
            {account: 'b.json', model: 'deepseek-v4'},
            {account: '', model: 'deepseek-v4'},
            {account: 'c.json', model: ''},
            null
        ]
    });
    assert.deepEqual(config.aggregateCandidates, [
        {account: 'a.json', model: 'deepseek-v4'},
        {account: 'b.json', model: 'deepseek-v4'}
    ]);
    resetRoutingConfigCache();
    assert.deepEqual(getAggregateCandidates(), [
        {account: 'a.json', model: 'deepseek-v4'},
        {account: 'b.json', model: 'deepseek-v4'}
    ]);
});

test('局部更新候选链不影响已开启的聚合开关', () => {
    setRoutingConfig({aggregateEnabled: true, aggregateCandidates: [{account: 'a.json', model: 'm1'}]});
    setRoutingConfig({aggregateCandidates: [{account: 'b.json', model: 'm2'}]});
    resetRoutingConfigCache();
    const config = getRoutingConfig();
    assert.equal(config.aggregateEnabled, true);
    assert.deepEqual(config.aggregateCandidates, [{account: 'b.json', model: 'm2'}]);
});

test('配置文件损坏时回退默认值且不抛异常', async () => {
    await writeFile(join(CODEBUDDY_CREDS_DIR, 'routing.json'), '{not valid json', 'utf8');
    resetRoutingConfigCache();
    assert.deepEqual(getRoutingConfig(), DEFAULT_ROUTING_CONFIG);
});
