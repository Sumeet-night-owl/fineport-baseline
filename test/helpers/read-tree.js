// Every file under a folder, recursively, including dotfiles and leftovers
// such as *.tmp and *.part (FIN-15). Used to prove the key is never saved.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';

/** @returns {Array<{ path: string, content: string }>} paths relative to `root` */
export function readTree(root) {
  if (!existsSync(root)) return [];
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      // latin1 keeps every byte, so a key inside binary data is still found.
      else files.push({ path: relative(root, path), content: readFileSync(path).toString('latin1') });
    }
  };
  walk(root);
  return files;
}

/** The concatenated contents of every file under `root`. */
export const readTreeText = (root) => readTree(root).map((f) => f.content).join('\n');
