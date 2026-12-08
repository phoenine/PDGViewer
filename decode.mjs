// 用站点自带的 WASM 解码器批量解 PDG。
// 用法:
//   node decode.mjs <input.pdg> <output.pbm>
//   node decode.mjs --dir <输入目录> <输出目录>
import fs from 'node:fs';
import path from 'node:path';
import createPDGModule from './pdg-decoder.js';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\//, ''));
const wasmBinary = fs.readFileSync(path.join(here, 'pdg-decoder.wasm'));
const mod = await createPDGModule({ wasmBinary });

function decodeOne(inPath, outPath) {
  const bytes = new Uint8Array(fs.readFileSync(inPath));
  const dataPtr = mod._malloc(bytes.length);
  if (!dataPtr) return { ok: false, err: 'malloc' };
  mod.HEAPU8.set(bytes, dataPtr);

  const width = mod._pdg_get_width(dataPtr, bytes.length);
  const height = mod._pdg_get_height(dataPtr, bytes.length);
  const format = mod._pdg_get_format(dataPtr, bytes.length);
  if (!width || !height || format === 0xff) {
    mod._pdg_free(dataPtr);
    return { ok: false, err: `bad header (${width}x${height}, fmt ${format})` };
  }

  const rowWords = (width >> 5) + ((width & 31) !== 0 ? 1 : 0);
  const rowBytes = rowWords * 4;
  const bitmapSize = rowBytes * height;
  const bitmapPtr = mod._pdg_alloc_bitmap(width, height);
  const rc = mod._pdg_decode_file(dataPtr, bytes.length, bitmapPtr, bitmapSize);
  if (rc !== 0) {
    mod._pdg_free(dataPtr);
    mod._pdg_free(bitmapPtr);
    return { ok: false, err: `decode rc=${rc}` };
  }

  // 输出 PBM(P4)：1=黑。WASM 的位图是 1=白，所以要反相。
  const bpr = (width + 7) >> 3;
  const header = `P4\n${width} ${height}\n`;
  const headerLen = Buffer.byteLength(header);
  const out = Buffer.alloc(headerLen + bpr * height);
  out.write(header, 0, 'ascii');
  const mask = width % 8 ? (0xff << (8 - (width % 8))) & 0xff : 0xff;
  for (let y = 0; y < height; y++) {
    const src = bitmapPtr + y * rowBytes;
    const dst = headerLen + y * bpr;
    for (let i = 0; i < bpr; i++) {
      out[dst + i] = (~mod.HEAPU8[src + i]) & 0xff;
    }
    out[dst + bpr - 1] &= mask;
  }
  fs.writeFileSync(outPath, out);

  mod._pdg_free(dataPtr);
  mod._pdg_free(bitmapPtr);
  return { ok: true, width, height };
}

const args = process.argv.slice(2);
if (args[0] === '--dir') {
  const [, inDir, outDir] = args;
  fs.mkdirSync(outDir, { recursive: true });
  const files = fs.readdirSync(inDir).filter((f) => /\.pdg$/i.test(f));
  // 自然排序：!00001 开头是封面
  files.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  console.log(`共 ${files.length} 页`);
  const t0 = Date.now();
  let ok = 0;
  const fails = [];
  files.forEach((f, i) => {
    const base = path.basename(f, path.extname(f));
    const r = decodeOne(path.join(inDir, f), path.join(outDir, base + '.pbm'));
    if (r.ok) ok++;
    else fails.push(`${f}: ${r.err}`);
    if ((i + 1) % 40 === 0 || i === files.length - 1) {
      const el = (Date.now() - t0) / 1000;
      console.log(`  ${i + 1}/${files.length}  ${el.toFixed(1)}s  ${((i + 1) / el).toFixed(1)} 页/秒`);
    }
  });
  const el = (Date.now() - t0) / 1000;
  console.log(`完成 ${ok}/${files.length}，${el.toFixed(1)}s`);
  if (fails.length) {
    console.log('失败:');
    fails.slice(0, 10).forEach((x) => console.log('  ' + x));
    process.exit(1);
  }
} else {
  const [inPath, outPath] = args;
  const r = decodeOne(inPath, outPath);
  if (!r.ok) {
    console.error('失败:', r.err);
    process.exit(1);
  }
  console.log(`OK ${r.width}x${r.height} -> ${outPath}`);
}
