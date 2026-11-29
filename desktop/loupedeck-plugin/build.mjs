// Bundles index.js (the SDK, ws and our own code) into dist/index.mjs and copies package/ (metadata, icons) next to it,
// the way Logitech's own template does, without minifying so the shipped code stays readable. Then `logitoolkit pack`
// zips dist/ into CertiFried.lplug4.
import { build } from 'esbuild';
import { postBuildProcessing } from '@logitech/plugin-toolkit';
import { esmShimPlugin } from '@logitech/plugin-toolkit/esbuild';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
rmSync(resolve(here, 'dist'), { recursive: true, force: true });
await build({
    entryPoints: [resolve(here, 'index.js')], bundle: true, outfile: resolve(here, 'dist', 'index.mjs'), platform: 'node', target: 'es2022', format: 'esm',
    minify: false, logLevel: 'warning', plugins: [esmShimPlugin({ require: true, globals: true })],
});
await postBuildProcessing(here, false);
console.log('built dist/');
