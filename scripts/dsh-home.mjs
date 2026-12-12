import os from 'node:os';
import path from 'node:path';

// Match @deepseek-ai/dsh-home-paths without requiring the host during standalone init.
export function resolveDshHome(configured, env = process.env) {
  const root = configured ?? (env.DSH_HOME?.trim() ? env.DSH_HOME : '~/.dsh');
  if (root === '~') return os.homedir();
  if (root.startsWith('~/') || root.startsWith('~\\'))
    return path.join(os.homedir(), root.slice(2));
  return path.resolve(root);
}
