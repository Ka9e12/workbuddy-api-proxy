/**
 * CodeBuddy 路由策略配置（聚合模型开关与「账号×模型」顺序链）
 *
 * 与凭证/积分状态放在同一目录（`.codebuddy/routing.json`），由面板读写。
 * 每次读取都检查文件 mtime，变更后自动生效，无需重启进程或广播。
 *
 * 聚合模型默认名为 `auto-route`，开启后出现在模型列表里，选中它即按 aggregateCandidates 顺序依次尝试。
 * @module services/codebuddy/routing-config
 */

import {existsSync, statSync, readFileSync} from 'fs';
import {join} from 'path';
import {CODEBUDDY_CREDS_DIR} from './config.js';
import {writeJsonAtomic} from '../../utils/atomic-store.js';
import logger from '../../utils/logger.js';

const ROUTING_FILE = 'routing.json';

/** 默认配置：聚合模型关闭、候选顺序链为空 */
const DEFAULT_CONFIG = {
    aggregateEnabled: false,
    aggregateModel: 'auto-route',
    aggregateCandidates: []
};

let cache = {file: null, mtimeMs: -1, config: null};

/** 配置文件绝对路径（跟随工作目录，测试可通过 cwd 切换） */
export function getRoutingConfigFile() {
    return join(process.cwd(), CODEBUDDY_CREDS_DIR, ROUTING_FILE);
}

function normalizeAccount(raw) {
    const name = String(raw ?? '').trim();
    if (!name) return '';
    // 只接受文件名（凭证文件名是账号的唯一键），防止路径穿越
    return name.split(/[\\/]/).pop() || '';
}

function normalizeCandidates(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const account = normalizeAccount(item.account);
        const model = String(item.model ?? '').trim();
        if (!account || !model) continue;
        const key = `${account}\u0000${model}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({account, model});
    }
    return out;
}

function normalizeConfig(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    // 旧版本默认名是 `auto`，读到时迁移成新的默认名，避免升级后聚合模型失效
    const rawModel = String(src.aggregateModel ?? '').trim();
    const aggregateModel = !rawModel || rawModel === 'auto' ? DEFAULT_CONFIG.aggregateModel : rawModel;
    return {
        aggregateEnabled: src.aggregateEnabled === true,
        aggregateModel,
        aggregateCandidates: normalizeCandidates(src.aggregateCandidates)
    };
}

/**
 * 读取路由配置（带 mtime 缓存；文件不存在/损坏时回退默认值）
 * @returns {{aggregateEnabled: boolean, aggregateModel: string, aggregateCandidates: Array<{account: string, model: string}>}}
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

/** 聚合模型是否开启 */
export function isAggregateEnabled() {
    return getRoutingConfig().aggregateEnabled === true;
}

/** 聚合模型名（默认 auto-route，除非配置文件里改了） */
export function getAggregateModel() {
    return getRoutingConfig().aggregateModel;
}

/** 聚合候选顺序链（账号文件名 × 模型名） */
export function getAggregateCandidates() {
    return getRoutingConfig().aggregateCandidates;
}

/**
 * 请求的模型名是否是聚合模型
 *
 * 只认「已开启 + 名字等于聚合模型名」：关闭时即使客户端发了 auto-route
 * 也不该走聚合路由，否则会以普通模型名打到上游再报错。
 * @param {string} name
 * @returns {boolean}
 */
export function isAggregateModelName(name) {
    const config = getRoutingConfig();
    return config.aggregateEnabled === true && String(name ?? '').trim() === config.aggregateModel;
}

/**
 * 写入路由配置（局部合并），返回写入后的完整配置
 * @param {Object} patch
 * @param {boolean} [patch.aggregateEnabled]
 * @param {string} [patch.aggregateModel]
 * @param {Array<{account: string, model: string}>} [patch.aggregateCandidates]
 */
export function setRoutingConfig(patch = {}) {
    const current = getRoutingConfig();
    const next = normalizeConfig({
        aggregateEnabled:
            patch.aggregateEnabled !== undefined ? patch.aggregateEnabled === true : current.aggregateEnabled,
        aggregateModel: patch.aggregateModel !== undefined ? patch.aggregateModel : current.aggregateModel,
        aggregateCandidates:
            patch.aggregateCandidates !== undefined ? patch.aggregateCandidates : current.aggregateCandidates
    });
    const file = getRoutingConfigFile();
    writeJsonAtomic(file, next, {backup: true});
    cache = {file, mtimeMs: -1, config: next};
    return next;
}

/** 仅供测试：丢弃 mtime 缓存 */
export function resetRoutingConfigCache() {
    cache = {file: null, mtimeMs: -1, config: null};
}

export {DEFAULT_CONFIG as DEFAULT_ROUTING_CONFIG};
