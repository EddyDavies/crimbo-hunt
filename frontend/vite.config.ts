import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// Multi-page build for Tiiny Host: index.html (player, owner 1) and host.html (owner 3).
// Relative base so the zipped dist works from any Tiiny path.
const root = fileURLToPath(new URL('.', import.meta.url));
const input: Record<string, string> = { host: resolve(root, 'host.html') };
if (existsSync(resolve(root, 'index.html'))) input.index = resolve(root, 'index.html');

export default defineConfig({
  root,
  base: './',
  server: { fs: { allow: [resolve(root, '..')] } },
  build: { outDir: 'dist', emptyOutDir: true, rollupOptions: { input } },
});
