/**
 * 按账号稳定派生设备身份（device token / machine id / session id）
 *
 * 背景（社区调研，2026-12）：
 * - Zhengyuuuui/workbuddy2api 的封禁复盘：通道可识别 + 设备指纹缺失 + 机器行为画像叠加；
 *   纪律是「一设备一账号一 token，严禁多账号共用」。
 * - niyouqianma/workbuddy2api-hub 的 OUTBOUND-HEADER-AUDIT：桌面端计费/聊天头包含
 *   X-Device-Token / X-Machine-ID / X-Session-ID，CLI 身份不含这些头；
 *   没有官方抓包夹具时不能凭猜改字节，因此这些头只在显式开启（设备身份模式）时发送。
 *
 * 设计：
 * - 同一账号（user_id 优先，其次文件名）→ 确定性派生的 deviceToken / machineId / sessionId，
 *   重启不漂移、账号之间不碰撞；不同账号即使共用同一密钥也得到不同身份。
 * - 派生密钥优先取环境变量 CODEBUDDY_DEVICE_SECRET；未配置时使用内置默认值并告警一次
 *   （默认值只用于让自建实例开箱可用，生产建议显式配置）。
 * - 凭证自带 device_token / machine_id / session_id 字段时显式覆盖派生值（兼容已抓包的真实设备）。
 * - deviceToken 形态参考社区记录的 465 字符设备指纹：前缀 + base64url 扩展，纯 ASCII 无敏感字符。
 * @module services/codebuddy/device-identity
 */

import {createHmac} from 'crypto';
import {basename} from 'path';
import logger from '../../utils/logger.js';

/** 内置默认派生密钥（仅用于本地/自建实例；生产请设置 CODEBUDDY_DEVICE_SECRET） */
const DEFAULT_DEVICE_SECRET = 'workbuddy-api-proxy-device-identity-v1';
const TOKEN_PREFIX = 'wt_';
const TOKEN_LENGTH = 465;

let warnedDefaultSecret = false;

function resolveSecret(override) {
    const explicit = override ?? process.env.CODEBUDDY_DEVICE_SECRET;
    if (explicit && String(explicit).trim()) return String(explicit);
    if (!warnedDefaultSecret) {
        logger.warn('[CodeBuddy] 未配置 CODEBUDDY_DEVICE_SECRET，设备身份使用内置默认密钥；多实例部署请显式配置同一密钥以保证身份稳定');
        warnedDefaultSecret = true;
    }
    return DEFAULT_DEVICE_SECRET;
}

/**
 * 账号稳定键：user_id 优先，其次文件名/email
 * @param {Object} credential
 * @returns {string}
 */
export function deviceAccountKey(credential) {
    if (!credential || typeof credential !== 'object') return '';
    const userId = credential.user_id || credential.userId;
    if (userId) return `uid:${String(userId)}`;
    const filename = credential.__filename || credential._filename || credential.filename;
    if (filename) return `file:${String(filename)}`;
    const filePath = credential.filePath || credential.file_path;
    if (filePath) return `file:${basename(String(filePath))}`;
    const email = credential.user_info?.email || credential.email;
    if (email) return `email:${String(email)}`;
    return '';
}

function hmac(secret, purpose, accountKey) {
    return createHmac('sha256', secret).update(`${purpose}|${accountKey}`).digest();
}

function expandToken(secret, accountKey, length) {
    const parts = [TOKEN_PREFIX];
    let produced = TOKEN_PREFIX.length;
    let counter = 0;
    while (produced < length) {
        const chunk = createHmac('sha256', secret)
            .update(`device-token|${accountKey}|${counter}`)
            .digest('base64url');
        parts.push(chunk);
        produced += chunk.length;
        counter++;
    }
    return parts.join('').slice(0, length);
}

function uuidFromBytes(bytes) {
    const b = Buffer.from(bytes.subarray(0, 16));
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // variant
    const hex = b.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 派生账号级设备身份
 * @param {Object} credential - 凭证数据对象
 * @param {Object} [options]
 * @param {string} [options.secret] - 派生密钥（默认读 CODEBUDDY_DEVICE_SECRET）
 * @returns {{deviceToken: string, machineId: string, sessionId: string, accountKey: string, source: string}|null}
 */
export function deriveDeviceIdentity(credential, options = {}) {
    const accountKey = deviceAccountKey(credential);
    if (!accountKey) return null;
    const secret = resolveSecret(options.secret);

    // 显式覆盖：凭证文件里已经记录了真实设备身份时直接沿用，不再派生
    const explicitToken = credential.device_token || credential.deviceToken;
    const explicitMachine = credential.machine_id || credential.machineId;
    const explicitSession = credential.session_id || credential.sessionId;
    if (explicitToken || explicitMachine || explicitSession) {
        return {
            deviceToken: explicitToken ? String(explicitToken) : expandToken(secret, accountKey, TOKEN_LENGTH),
            machineId: explicitMachine ? String(explicitMachine) : uuidFromBytes(hmac(secret, 'machine-id', accountKey)),
            sessionId: explicitSession ? String(explicitSession) : uuidFromBytes(hmac(secret, 'session-id', accountKey)),
            accountKey,
            source: 'credential'
        };
    }

    return {
        deviceToken: expandToken(secret, accountKey, TOKEN_LENGTH),
        machineId: uuidFromBytes(hmac(secret, 'machine-id', accountKey)),
        sessionId: uuidFromBytes(hmac(secret, 'session-id', accountKey)),
        accountKey,
        source: 'derived'
    };
}

/**
 * 设备身份头是否启用。
 * 默认关闭：CLI 身份下官方 CLI 包不含这些头，盲目添加反而形成新的指纹差异。
 * 设置 CODEBUDDY_DEVICE_HEADERS=1 或凭证显式带 device_headers=true 时启用。
 * @param {Object} [credential]
 * @returns {boolean}
 */
export function deviceHeadersEnabled(credential) {
    if (credential && (credential.device_headers === true || credential.deviceHeaders === true)) return true;
    if (credential && (credential.device_headers === false || credential.deviceHeaders === false)) return false;
    const raw = String(process.env.CODEBUDDY_DEVICE_HEADERS || '').trim().toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/**
 * 取该凭证的设备身份头；未启用时返回空对象
 * @param {Object} credential
 * @param {Object} [options]
 * @returns {Object}
 */
export function deviceIdentityHeaders(credential, options = {}) {
    if (!deviceHeadersEnabled(credential)) return {};
    const identity = deriveDeviceIdentity(credential, options);
    if (!identity) return {};
    return {
        'X-Device-Token': identity.deviceToken,
        'X-Machine-ID': identity.machineId,
        'X-Session-ID': identity.sessionId
    };
}
