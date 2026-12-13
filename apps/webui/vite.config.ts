import { defineConfig } from 'vite';
import { resolve } from 'node:path';
export default defineConfig({
  root: resolve('apps/webui'),
  build: { outDir: resolve('dist/web'), emptyOutDir: true },
  esbuild: { jsx: 'automatic' },
});
