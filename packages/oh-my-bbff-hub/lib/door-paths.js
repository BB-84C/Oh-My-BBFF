// Door-owned path contract. Change independently of Hub launch paths.
import { homedir as osHome } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';

export const PROFILE = 'web';
export const HUB_PORT = 3079;
export const BACKEND_RESERVED_PORTS = Object.freeze([3079, 3080]);
export const isHubProfile = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) && !/^(?:node_modules|bbff-hub|desktop|__proto__|constructor|prototype)$/i.test(name);

// Same env/fallback and tilde semantics as dsh-home-paths. Resolve before chdir.
export function resolveDshHome({ env = process.env, homedir = osHome, cwd = process.cwd() } = {}) {
  let value = env.DSH_HOME;
  if (value === undefined || !value.trim()) value = join(homedir(), '.dsh');
  if (value === '~') value = homedir();
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = join(homedir(), value.slice(2));
  return resolve(cwd, value);
}

export function hubPaths(home, profile = PROFILE) {
  if (!isHubProfile(profile)) throw new Error('Invalid Hub-managed DSH profile name');
  if (!isAbsolute(home) || resolve(home) === parse(resolve(home)).root) throw new Error('Require an absolute DSH home below the drive root');
  home = resolve(home);
  const root = join(home, 'hub'), logs = join(root, 'logs'), overlays = join(root, 'overlays'), run = join(root, 'run');
  const auth = join(root, 'auth'), runtime = join(root, 'runtime'), cwd = join(runtime, profile);
  const generation = id => {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid launch generation');
    return Object.freeze({ log: join(logs, `${profile}-${id}.log`), overlay: join(overlays, `${profile}-${id}.patch.yml`), receipt: join(run, `${profile}-${id}.json`) });
  };
  return Object.freeze({ home, root, profile, profileDir: join(home, 'profiles', profile), logs, overlays, run, auth, runtime, cwd, state: join(root,'state.json'), authKey: join(auth,'signing.key'), pendingTokens: join(auth,'launch-tokens.json'), deviceState: join(auth,'devices.json'), generation, directories: Object.freeze([root, logs, overlays, run, auth, runtime, cwd]) });
}
