import {readFileSync, writeFileSync, renameSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {homedir} from 'node:os';

export const {state, desktop_queue: desktopQueue = false} = JSON.parse(
  readFileSync(new URL('./config/paths.json', import.meta.url), 'utf8'),
);
if (typeof state !== 'string' || !isAbsolute(state)) throw new Error('Invalid bg_bash state directory');
if (typeof desktopQueue !== 'boolean') throw new Error('Invalid bg_bash Desktop queue setting');
export const socketPath = process.env.WAYSTONE_BG_BASH_SOCKET ??
  join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control', 'app-server-control.sock');

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function saveJson(file, value) {
  const temp = file + '.tmp';
  writeFileSync(temp, JSON.stringify(value) + '\n', {mode: 0o600, flag: 'wx'});
  renameSync(temp, file);
}
