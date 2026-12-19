import { lstatSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

const IS_WINDOWS = process.platform === 'win32';

function normalizePath(p: string): string {
  const abs = resolve(p);
  return IS_WINDOWS ? abs.toLowerCase() : abs;
}

/**
 * Validates that every requested upload file resides strictly inside one of `allowedRoots`,
 * blocking traversal (`..`), UNC/device paths, null bytes, and symlink escapes.
 */
export function validateUploadPaths(files: string[], allowedRoots?: string[]): string[] {
  if (!allowedRoots || allowedRoots.length === 0) {
    return files;
  }

  const resolvedRoots = allowedRoots.map((root) => {
    const real = realpathSync(resolve(root));
    const norm = normalizePath(real);
    return norm.endsWith(sep) ? norm : `${norm}${sep}`;
  });

  const validated: string[] = [];
  for (const rawPath of files) {
    if (!rawPath || rawPath.includes('\0')) {
      throw new Error(`Upload path denied (invalid characters): "${rawPath}"`);
    }
    if (/^(\\\\|\/\/|\\\\\?\\)/.test(rawPath)) {
      throw new Error(`Upload path denied (UNC/device paths not allowed): "${rawPath}"`);
    }

    const abs = resolve(rawPath);
    let real: string;
    try {
      const stat = lstatSync(abs);
      if (stat.isDirectory()) {
        throw new Error(`Upload path denied (directory cannot be uploaded): "${rawPath}"`);
      }
      real = realpathSync(abs);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Upload path denied')) {
        throw err;
      }
      throw new Error(`Upload file not found or unreadable: "${rawPath}"`);
    }

    const norm = normalizePath(real);
    const allowed = resolvedRoots.some((rootWithSep) => norm.startsWith(rootWithSep));
    if (!allowed) {
      throw new Error(
        `Upload path denied: "${rawPath}" is outside allowedUploadRoots (${allowedRoots.join(', ')})`,
      );
    }
    validated.push(real);
  }

  return validated;
}
