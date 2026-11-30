// Bundles the UI into one HTML file (styles and script inline) that native\src\host.c embeds:
//   node ui\build.mjs [out]      default out: native\out\ui.html
// The file is rewritten only when its content changes, so the C build does not redo work.
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || path.join(dir, '..', 'native', 'out', 'ui.html'));


async function bundle(entry, template, output, styles) {
  const js = await esbuild.build({
    entryPoints: [path.join(dir, 'src', entry)],
    bundle: true,
    minify: true,
    write: false,
    format: 'iife',
    target: 'chrome120',
    charset: 'utf8',
    legalComments: 'none',
  });
  const source = styles.map((file) => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n');
  const css = await esbuild.transform(source, { loader: 'css', minify: true, charset: 'utf8' });
  const html = fs.readFileSync(path.join(dir, template), 'utf8')
    .replace('/*STYLE*/', () => css.code)
    .replace('/*SCRIPT*/', () => js.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  if (!fs.existsSync(output) || fs.readFileSync(output, 'utf8') !== html) fs.writeFileSync(output, html);
  console.log(`ui: ${path.relative(process.cwd(), output)} (${Math.round(Buffer.byteLength(html) / 1024)} KB)`);
}

await bundle('main.ts', 'index.html', out, ['src/style.css']);
await bundle('history.ts', 'history.html', path.join(path.dirname(out), 'history.html'), ['src/style.css', 'history.css']);
