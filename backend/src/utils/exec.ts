import { execFile } from 'node:child_process';
import fs from 'node:fs';

/** Shape returned by every binary invocation in this backend. */
export interface ExecResult {
    stdout: string;
    stderr: string;
}

/**
 * Execute a Windows binary safely using execFile (no shell interpolation,
 * preventing command injection). Hides the console window on Windows.
 */
export function execBinary(
    executablePath: string,
    args: readonly string[],
    timeoutMs = 10000
): Promise<ExecResult> {
    // YouTube / playlist --dump-single-json easily exceeds Node's default
    // 1MB execFile maxBuffer, so keep it at 20MB.
    const MAX_BUFFER = 20 * 1024 * 1024;
    return new Promise<ExecResult>((resolve, reject) => {
        if (!fs.existsSync(executablePath)) {
            reject(new Error(`Binary not found: ${executablePath}`));
            return;
        }
        /**
         * yt-dlp prints progress/warnings on stderr and puts the single useful
         * line in `ERROR: ...`. Surface that first line instead of dumping
         * megabytes of noise into the HTTP response.
         */
        const extractErrorLine = (stderr: string | null | undefined, fallback: string): string => {
            const lines = String(stderr ?? '')
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter((line) => line.length > 0);
            const errorLine = lines.find((line) => /^ERROR:/i.test(line));
            if (errorLine)
                return errorLine.replace(/^ERROR:\s*/i, '');
            return lines[0] ?? fallback;
        };
        execFile(executablePath, args as string[], {
            windowsHide: true,
            timeout: timeoutMs,
            encoding: 'utf8',
            maxBuffer: MAX_BUFFER,
        }, (error, stdout, stderr) => {
            if (error) {
                if (error.killed || error.signal === 'SIGTERM') {
                    reject(new Error(`Binary timed out after ${timeoutMs}ms: ${executablePath} ${args.join(' ')}`));
                    return;
                }
                const message = extractErrorLine(String(stderr ?? ''), error.message || `Unknown error executing ${executablePath}`);
                reject(new Error(message));
                return;
            }
            resolve({
                stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
                stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
            });
        });
    });
}
