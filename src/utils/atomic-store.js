import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import logger from './logger.js';

let tmpSeq = 0;

/**
 * 原子写 JSON 文件：先写同目录临时文件再 rename，避免写到一半断电/被杀留下半截文件。
 * Windows 上 rename 目标存在时可能报 EPERM/EEXIST，退回直接覆盖。
 */
export function writeJsonAtomic(filePath, data, { spaces = 2, backup = false } = {}) {
    const dir = dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${++tmpSeq}`;
    const body = typeof data === 'string' ? data : JSON.stringify(data, null, spaces);
    try {
        writeFileSync(tmp, body, 'utf8');
        if (backup && existsSync(filePath)) {
            try {
                copyFileSync(filePath, `${filePath}.bak`);
            } catch {
                /* 备份失败不影响主流程 */
            }
        }
        try {
            renameSync(tmp, filePath);
        } catch {
            writeFileSync(filePath, body, 'utf8');
            try {
                unlinkSync(tmp);
            } catch {
                /* ignore */
            }
        }
    } catch (error) {
        try {
            if (existsSync(tmp)) unlinkSync(tmp);
        } catch {
            /* ignore */
        }
        throw error;
    }
}

/**
 * 读 JSON 文件；主文件损坏时回退到 .bak 备份，返回 { data, recovered, corrupted }。
 */
export function readJsonWithFallback(filePath, fallback = null) {
    const tryRead = (p) => {
        if (!existsSync(p)) return { ok: false, missing: true };
        try {
            return { ok: true, data: JSON.parse(readFileSync(p, 'utf8')) };
        } catch (error) {
            return { ok: false, error };
        }
    };

    const primary = tryRead(filePath);
    if (primary.ok) return { data: primary.data, recovered: false, corrupted: false };
    if (primary.missing) return { data: fallback, recovered: false, corrupted: false };

    const backup = tryRead(`${filePath}.bak`);
    if (backup.ok) {
        logger.warn(`状态文件损坏，已从备份恢复: ${filePath}`);
        return { data: backup.data, recovered: true, corrupted: true };
    }
    logger.warn(`状态文件损坏且无可用备份，使用默认值: ${filePath} (${primary.error?.message || 'unknown'})`);
    return { data: fallback, recovered: false, corrupted: true };
}

export function readJsonSafe(filePath, fallback = null) {
    return readJsonWithFallback(filePath, fallback).data;
}
