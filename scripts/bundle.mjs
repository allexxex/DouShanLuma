import { build } from 'esbuild';
await build({
  entryPoints: ['apps/server/main.ts'],
  platform: 'node',
  target: 'node24',
  bundle: true,
  format: 'cjs',
  outfile: 'dist/server.cjs',
  external: ['bufferutil', 'utf-8-validate', 'pino-pretty'],
});
await build({
  entryPoints: ['packages/client-sdk/client.mts'],
  platform: 'node',
  target: 'node24',
  bundle: true,
  format: 'esm',
  outfile: 'dist/client.mjs',
});
await build({
  entryPoints: ['apps/mcp/main.ts'],
  platform: 'node',
  target: 'node24',
  bundle: true,
  format: 'cjs',
  outfile: 'dist/mcp.cjs',
});
