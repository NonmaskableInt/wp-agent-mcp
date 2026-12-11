import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';

export interface ConfineOptions {
  /** The environment variable that sets the root; named in every error so the fix is clear. */
  env_name: string;
  /** What the path must be: a directory (build output) or a single file (an upload). */
  kind: 'file' | 'dir';
  /** What the user must put in the root, for the fix text, e.g. "the project directory that holds your build output". */
  holds: string;
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    throw new Error(`Path does not exist: ${p}`);
  }
};

/**
 * Confines a local path to an allowed root so an agent (or an injected prompt) cannot read arbitrary
 * local files. The root is the `root_setting`, or the current working directory when unset. The path is
 * checked lexically before any filesystem probe, then again after symlinks are resolved, so a link
 * pointing out of the root is refused. Roots that are `/`, the home directory or contain it are refused,
 * and so is any hidden path segment below the root. Returns the resolved path.
 */
export function confine_path(path: string, root_setting: string | undefined, opts: ConfineOptions): string {
  const { env_name, kind, holds } = opts;
  const noun = kind === 'dir' ? 'build' : 'upload';
  const verb = kind === 'dir' ? 'publish' : 'upload';
  const root = real_root(resolve(root_setting ?? process.cwd()), kind);
  const home = real(homedir());
  const fix = `Set ${env_name} to ${holds}.`;

  // Too broad if it IS the filesystem root, or if home is the root or anywhere inside it
  // (a root of /Users would otherwise allow /Users/<me>/Documents).
  const home_rel = relative(root, home);
  const contains_home = !(home_rel === '..' || home_rel.startsWith(`..${sep}`) || isAbsolute(home_rel));
  if (root === parse(root).root || contains_home) {
    throw new Error(`The allowed ${noun} root is ${root}, which is too broad to ${verb} from. ${fix}`);
  }

  const outside = (p: string) => {
    const rel = relative(root, p);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  };
  const refuse = (p: string) => new Error(`${p} is outside the allowed ${noun} root ${root}. ${fix}`);

  // Lexical check first: refuse without probing the filesystem, so a path outside the jail
  // cannot be used to learn what exists there.
  const wanted = isAbsolute(path) ? resolve(path) : resolve(root, path);
  if (outside(wanted)) throw refuse(wanted);

  // Then resolve symlinks and check again: a link inside the root must not lead out of it.
  const target = real_target(wanted, kind);
  if (target === parse(target).root || target === home) {
    throw new Error(`${kind === 'dir' ? 'Publishing' : 'Uploading'} ${target} is not allowed. ${fix}`);
  }
  // For a file, name the path the caller gave, not where a link points: that would reveal what exists outside.
  if (outside(target)) throw refuse(kind === 'dir' ? target : wanted);

  // Refuse any hidden segment below the root (judged on the symlink-resolved path, so a visible
  // link into a hidden directory or file is caught too).
  const hidden = relative(root, target).split(sep).find((seg) => seg.startsWith('.') && seg !== '');
  if (hidden) {
    const what = kind === 'dir' ? 'a hidden directory' : 'a hidden file or directory';
    throw new Error(`${kind === 'dir' ? target : wanted} is inside ${what} (${hidden}), which is never ${kind === 'dir' ? 'published' : 'uploaded'}. ${fix}`);
  }
  return target;
}

// The original messages named a directory; keep them word for word for the dir kind.
function real_root(p: string, kind: 'file' | 'dir'): string {
  try {
    return realpathSync(p);
  } catch {
    throw new Error(kind === 'dir' ? `Directory does not exist: ${p}` : `Upload root does not exist: ${p}`);
  }
}

function real_target(p: string, kind: 'file' | 'dir'): string {
  try {
    return realpathSync(p);
  } catch {
    throw new Error(kind === 'dir' ? `Directory does not exist: ${p}` : `File does not exist: ${p}`);
  }
}
