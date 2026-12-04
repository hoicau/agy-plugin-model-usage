import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const result = await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'app.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2022'],
  write: false,
});

const jsCode = result.outputFiles[0].text;
const cssCode = fs.readFileSync(path.join(__dirname, 'src', 'styles.css'), 'utf8');
const htmlTemplate = fs.readFileSync(path.join(__dirname, 'src', 'index.html'), 'utf8');

const bundled = htmlTemplate
  .replace('/*__INLINE_CSS__*/', () => cssCode)
  .replace('/*__INLINE_JS__*/', () => jsCode);

const outDir = path.join(__dirname, '..', 'dist');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'app.html');
fs.writeFileSync(outPath, bundled, 'utf8');

const sizeKb = (Buffer.byteLength(bundled, 'utf8') / 1024).toFixed(1);
console.log(`Built ${outPath} (${sizeKb} KiB)`);
