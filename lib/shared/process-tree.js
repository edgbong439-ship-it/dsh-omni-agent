import { spawn } from 'node:child_process';
/**
 * Kill a process and its descendants. On Windows this uses `taskkill /T /F`
 * (no console window); on POSIX it signals the detached process group and
 * falls back to the single PID.
 */
export async function killProcessTree(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        throw new RangeError(`Invalid pid: ${pid}`);
    if (process.platform === 'win32') {
        await new Promise((resolve) => {
            let settled = false;
            const finish = () => { if (!settled) {
                settled = true;
                resolve();
            } };
            const child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            child.once('error', () => {
                try {
                    process.kill(pid);
                }
                catch { /* already gone */ }
                finish();
            });
            child.once('close', () => finish());
        });
        return;
    }
    try {
        process.kill(-pid, 'SIGKILL');
        return;
    }
    catch (error) {
        if (error?.code === 'ESRCH')
            return;
    }
    try {
        process.kill(pid, 'SIGKILL');
    }
    catch (error) {
        if (error?.code !== 'ESRCH')
            throw error;
    }
}
//# sourceMappingURL=process-tree.js.map