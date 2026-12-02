import { execFile } from 'node:child_process';
const RESERVED_NAMES = new Set([
    'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);
const MAX_NAME_LENGTH = 180;
/** Split a filename into base + extension without losing dotfiles. */
function splitExtension(name) {
    const dot = name.lastIndexOf('.');
    if (dot <= 0 || dot === name.length - 1)
        return { base: name, ext: '' };
    const ext = name.slice(dot);
    // Only treat it as an extension when it looks like one (<= 12 chars).
    if (ext.length > 13)
        return { base: name, ext: '' };
    return { base: name.slice(0, dot), ext };
}
/**
 * Produce a filename that is safe on Windows:
 *  - replaces `< > : " / \ | ? *` and control chars with `_`
 *  - strips trailing dots/spaces (illegal on Windows)
 *  - avoids reserved device names (CON, PRN, NUL, COM1-9, LPT1-9)
 *  - truncates the base name while preserving the extension
 */
export function sanitizeFilename(name, fallback = 'download') {
    let out = String(name ?? '');
    // 1. Forbidden Windows characters + control characters. The class is
    // assembled from char codes so no shell/TS escaping can ever mangle it.
    const forbidden = '[<>:"/' +
        String.fromCharCode(92) + // backslash
        '|?*' +
        String.fromCharCode(0) +
        '-' +
        String.fromCharCode(31) +
        ']';
    out = out.replace(new RegExp(forbidden, 'g'), '_');
    // 2. Collapse whitespace and strip leading/trailing dots and spaces
    out = out.replace(/\s+/g, ' ').trim();
    out = out.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
    // 3. Truncate while preserving the extension
    if (out.length > MAX_NAME_LENGTH) {
        const { base, ext } = splitExtension(out);
        const budget = Math.max(1, MAX_NAME_LENGTH - ext.length);
        out = `${base.slice(0, budget).replace(/[.\s]+$/, '')}${ext}`;
    }
    // 4. Reserved device names (also when they carry an extension, e.g. CON.txt)
    if (!out.includes('.')) {
        if (RESERVED_NAMES.has(out.toUpperCase()))
            out = `_${out}`;
    }
    else {
        const head = out.slice(0, out.indexOf('.'));
        if (RESERVED_NAMES.has(head.toUpperCase()))
            out = `_${out}`;
    }
    // 5. Windows also rejects names that are only dots.
    if (out.length === 0 || /^[.\s]*$/.test(out))
        return fallback;
    return out;
}
/** Backwards-compatible alias used across the backend. */
export const sanitizeWindowsFilename = sanitizeFilename;
/**
 * Kill an entire Windows process tree, ignoring errors if the process
 * has already exited.
 */
export function killProcessTreeWindows(pid) {
    return new Promise<void>((resolve) => {
        if (!Number.isFinite(pid) || pid <= 0) {
            resolve();
            return;
        }
        try {
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
        }
        catch {
            resolve();
        }
    });
}
