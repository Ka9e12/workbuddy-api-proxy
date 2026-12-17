import test from 'node:test';
import assert from 'node:assert/strict';
import {rm, mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

process.env.CODEBUDDY_CREDS_DIR = '.tmp-routing-config-creds';

const {getRoutingConfig, getModelFallbackChain, isFallbackPreferExpiringEnabled, setRoutingConfig, setModelFallbackChain, resetRoutingConfigCache, DEFAULT_ROUTING_CONFIG} =
    await import('../src/services/codebuddy/routing-config.js');
const {CODEBUDDY_CREDS_DIR} = await import('../src/services/codebuddy/config.js');

test.before(async () => {
    await rm(CODEBUDDY_CREDS_DIR, {recursive: true, force: true});
    await mkdir(CODEBUDDY_CREDS_DIR, {recursive: true});
    resetRoutingConfigCache();
});

test.after(async () => {
    await rm(CODEBUDDY_CREDS_DIR, {recursive: true, force: true});
});

test('默认配置：无降级链，兜底优先作废包开启', () => {
    resetRoutingConfigCache();
    assert.deepEqual(getRoutingConfig(), DEFAULT_ROUTING_CONFIG);
    assert.deepEqual(getModelFallbackChain('deepseek-v4-pro'), []);
    assert.equal(isFallbackPreferExpiringEnabled(), true);
});

test('设置降级链后能读回，且排除自环与重复', () => {
    const config = setRoutingConfig({
        modelFallbackChains: {
            'deepseek-v4-pro': ['deepseek-v4', 'deepseek-v4', 'deepseek-v4-pro', 'deepseek-v3']
        }
    });
    assert.deepEqual(config.modelFallbackChains['deepseek-v4-pro'], ['deepseek-v4', 'deepseek-v3']);
    resetRoutingConfigCache();
    assert.deepEqual(getModelFallbackChain('deepseek-v4-pro'), ['deepseek-v4', 'deepseek-v3']);
    assert.deepEqual(getModelFallbackChain('unknown-model'), []);
});

test('fallbackPreferExpiring 可关闭并可读回', () => {
    setRoutingConfig({fallbackPreferExpiring: false});
    resetRoutingConfigCache();
    assert.equal(isFallbackPreferExpiringEnabled(), false);
    setRoutingConfig({fallbackPreferExpiring: true});
    resetRoutingConfigCache();
    assert.equal(isFallbackPreferExpiringEnabled(), true);
});

test('setModelFallbackChain 传空数组会删除该模型的降级链', () => {
    setModelFallbackChain('glm-5', ['glm-4']);
    assert.deepEqual(getModelFallbackChain('glm-5'), ['glm-4']);
    setModelFallbackChain('glm-5', []);
    resetRoutingConfigCache();
    assert.deepEqual(getModelFallbackChain('glm-5'), []);
});

test('配置文件损坏时回退默认值且不抛异常', async () => {
    await writeFile(join(CODEBUDDY_CREDS_DIR, 'routing.json'), '{not valid json', 'utf8');
    resetRoutingConfigCache();
    const config = getRoutingConfig();
    assert.deepEqual(config, DEFAULT_ROUTING_CONFIG);
});
