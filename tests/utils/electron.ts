import { execFile, type ChildProcess } from 'node:child_process';
import type { ElectronApplication } from '../../playwright';

const hasExited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;

const readUnixProcessTable = () =>
  new Promise<string>((resolve, reject) => {
    execFile(
      'ps',
      ['-A', '-o', 'pid=,ppid='],
      { encoding: 'utf8' },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      }
    );
  });

const unixDescendants = async (rootPid: number) => {
  const children = new Map<number, number[]>();
  for (const line of (await readUnixProcessTable()).split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    children.set(parentPid, [...(children.get(parentPid) || []), pid]);
  }

  const descendants: number[] = [];
  const visit = (parentPid: number) => {
    for (const childPid of children.get(parentPid) || []) {
      descendants.push(childPid);
      visit(childPid);
    }
  };
  visit(rootPid);
  return descendants.reverse();
};

const killPid = (pid: number) => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error: any) {
    if (error?.code !== 'ESRCH') throw error;
  }
};

const killProcessTree = async (pid: number) => {
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    return;
  }

  const descendants = await unixDescendants(pid);
  for (const descendant of descendants) killPid(descendant);
  killPid(pid);
};

export const crashElectronApp = async (
  app: ElectronApplication,
  timeout = 10_000
) => {
  const child = app.process();
  if (!child?.pid) throw new Error('Electron process was not available');
  if (hasExited(child)) return;

  let timeoutId: NodeJS.Timeout;
  let stopWaiting = () => {};
  const exit = new Promise<void>((resolve, reject) => {
    const onExit = () => {
      clearTimeout(timeoutId);
      resolve();
    };
    stopWaiting = () => {
      clearTimeout(timeoutId);
      child.off('exit', onExit);
    };
    child.once('exit', onExit);
    timeoutId = setTimeout(() => {
      child.off('exit', onExit);
      reject(new Error('Electron process tree did not exit after the simulated crash'));
    }, timeout);
  });

  try {
    await killProcessTree(child.pid);
    await exit;
  } catch (error) {
    stopWaiting();
    if (!hasExited(child)) throw error;
  }
};
