/**
 * CodeBuddy 路由策略配置（模型降级链、兜底偏好）
 *
 * 与凭证/积分状态放在同一目录（`.codebuddy/routing.json`），由面板读写。
 * 每次读取都检查文件 mtime，变更后自动生效，无需重启进程或广播。
 * @module services/codebuddy/routing-config
 */

import {existsSync, statSync, readFileSync} from 'fs';
import {join} from 'path';
import {CODEBUDDY_CREDS_DIR} from './config.js';
import {writeJsonAtomic} from '../../utils/atomic-store.js';
import logger from '../../utils/logger.js';

const ROUTING_FILE = 'routing.json';

/** 默认配置：不配置任何降级链；兜底优先最近作废积分包所属账号（通用规则，不绑定站点/模型） */
const DEFAULT_CONFIG = {
    modelFallbackChains: {},
    fallbackPreferExpiring: true
};

let cache = {file: null, mtimeMs: -1, config: null};

/** 配置文件绝对路径（跟随工作目录，测试可通过 cwd 切换） */
export function getRoutingConfigFile() {
    return join(process.cwd(), CODEBUDDY_CREDS_DIR, ROUTING_FILE);
}

function normalizeChain(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
        const name = String(item ?? '').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
    }
    return out;
}

function normalizeConfig(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const chains = {};
    if (src.modelFallbackChains && typeof src.modelFallbackChains === 'object' && !Array.isArray(src.modelFallbackChains)) {
        for (const [from, to] of Object.entries(src.modelFallbackChains)) {
            const source = String(from ?? '').trim();
            if (!source) continue;
            const chain = normalizeChain(to).filter((m) => m !== source);
            if (chain.length > 0) chains[source] = chain;
        }
    }
    return {
        modelFallbackChains: chains,
        fallbackPreferExpiring: src.fallbackPreferExpiring !== false
    };
}

/**
 * 读取路由配置（带 mtime 缓存；文件不存在/损坏时回退默认值）
 * @returns {{modelFallbackChains: Object<string, string[]>, fallbackPreferExpiring: boolean}}
 */
export function getRoutingConfig() {
    const file = getRoutingConfigFile();
    let mtimeMs = -1;
    try {
        if (existsSync(file)) mtimeMs = statSync(file).mtimeMs;
    } catch {
        mtimeMs = -1;
    }
    if (cache.config && cache.file === file && cache.mtimeMs === mtimeMs) {
        return cache.config;
    }
    let parsed = null;
    if (mtimeMs >= 0) {
        try {
            parsed = JSON.parse(readFileSync(file, 'utf8'));
        } catch (error) {
            logger.warn(`路由配置文件解析失败，回退默认值：${error.message}`);
        }
    }
    const config = normalizeConfig(parsed || {});
    cache = {file, mtimeMs, config};
    return config;
}

/**
 * 取某模型的降级链（不含主模型本身，按配置顺序）
 * @param {string} model
 * @returns {string[]}
 */
export function getModelFallbackChain(model) {
    const name = String(model ?? '').trim();
    if (!name) return [];
    const chain = getRoutingConfig().modelFallbackChains[name];
    return Array.isArray(chain) ? chain.filter((m) => m && m !== name) : [];
}

/**
 * 兜底选择时是否优先「最近作废积分包」所属账号
 * @returns {boolean}
 */
export function isFallbackPreferExpiringEnabled() {
    return getRoutingConfig().fallbackPreferExpiring !== false;
}

/**
 * 写入路由配置（局部合并），返回写入后的完整配置
 * @param {Object} patch
 * @param {Object<string, string[]>} [patch.modelFallbackChains]
 * @param {boolean} [patch.fallbackPreferExpiring]
 */
export function setRoutingConfig(patch = {}) {
    const current = getRoutingConfig();
    const next = normalizeConfig({
        modelFallbackChains:
            patch.modelFallbackChains !== undefined ? patch.modelFallbackChains : current.modelFallbackChains,
        fallbackPreferExpiring:
            patch.fallbackPreferExpiring !== undefined
                ? patch.fallbackPreferExpiring
                : current.fallbackPreferExpiring
    });
    const file = getRoutingConfigFile();
    writeJsonAtomic(file, next, {backup: true});
    cache = {file, mtimeMs: -1, config: next};
    return next;
}

/**
 * 设置单个模型的降级链；传空数组/空值表示删除该模型的配置
 * @param {string} model
 * @param {string[]} chain
 */
export function setModelFallbackChain(model, chain) {
    const source = String(model ?? '').trim();
    if (!source) return getRoutingConfig();
    const current = getRoutingConfig();
    const chains = {...current.modelFallbackChains};
    const normalized = normalizeChain(chain).filter((m) => m !== source);
    if (normalized.length > 0) chains[source] = normalized;
    else delete chains[source];
    return setRoutingConfig({modelFallbackChains: chains});
}

/** 仅供测试：丢弃 mtime 缓存 */
export function resetRoutingConfigCache() {
    cache = {file: null, mtimeMs: -1, config: null};
}

export {DEFAULT_CONFIG as DEFAULT_ROUTING_CONFIG};
