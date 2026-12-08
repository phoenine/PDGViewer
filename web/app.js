/* PDG 单文件阅读器 —— 主逻辑
 * 依赖：同文件内先注入的 pdg-decoder.js（Emscripten 胶水）与 WASM_B64。
 */
'use strict';

const GAP = 16;                 // 页间距
const MAX_PACKED = 120;         // 打包位图缓存页数（~490KB/页 → 约 59MB）
const MAX_BITMAP = 8;           // ImageBitmap 缓存页数（GPU）
const PROG_KEY = 'pdg.reader.progress.v1';

const state = {
  n: 0,
  files: [],                    // {name, file}[]，按需读取
  dims: [],                     // {w,h}（统一用首页尺寸）
  totalBytes: 0,
  tops: [],                     // 每页顶部 y
  heights: [],
  widths: [],
  zoom: 1,
  fit: 'width',                 // 'width' | 'manual'
  current: 0,
  sideOpen: false,
  thumbW: 96,
  fp: '',
  packed: new Map(),            // i -> {w,h,rowBytes,data}
  packedOrder: [],
  bitmaps: new Map(),           // i -> ImageBitmap
  bitmapOrder: [],
  thumbs: new Map(),            // i -> ImageBitmap（缩略图）
  thumbOrder: [],
  pending: new Map(),           // i -> Promise
  els: new Map(),               // i -> HTMLElement
};

let mod = null;
let ready = false;

const $ = (s) => document.querySelector(s);
const viewport = $('#viewport');
const spacer = $('#spacer');
const statusEl = $('#status');

function setStatus(t) { statusEl.textContent = t; }

/** 工具栏下沿的细进度条：传 0..1 显示进度，'indet' 显示不定态，null 隐藏 */
function setProgress(v) {
  const el = document.getElementById('progress');
  const fill = document.getElementById('progress-fill');
  if (!el || !fill) return;
  if (v === null) { el.classList.remove('on', 'indet'); return; }
  el.classList.add('on');
  if (v === 'indet') { el.classList.add('indet'); return; }
  el.classList.remove('indet');
  fill.style.width = Math.round(Math.max(0, Math.min(1, v)) * 100) + '%';
}

/* ---------------- WASM ---------------- */

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function initWasm() {
  mod = await createPDGModule({ wasmBinary: b64ToBytes(WASM_B64) });
  ready = true;
  setStatus('');
  $('#pick-folder').disabled = false;
  $('#pick-files').disabled = false;
  $('#hint').style.display = '';
}

function hdr(bytes) {
  const p = mod._malloc(bytes.length);
  mod.HEAPU8.set(bytes, p);
  const w = mod._pdg_get_width(p, bytes.length);
  const h = mod._pdg_get_height(p, bytes.length);
  const f = mod._pdg_get_format(p, bytes.length);
  mod._pdg_free(p);
  return { w, h, f };
}

async function readFile(i) {
  return new Uint8Array(await state.files[i].file.arrayBuffer());
}

async function decodePacked(i) {
  const bytes = await readFile(i);
  const p = mod._malloc(bytes.length);
  mod.HEAPU8.set(bytes, p);
  const w = mod._pdg_get_width(p, bytes.length);
  const h = mod._pdg_get_height(p, bytes.length);
  const rowWords = (w >> 5) + ((w & 31) ? 1 : 0);
  const rowBytes = rowWords * 4;
  const bp = mod._pdg_alloc_bitmap(w, h);
  let out = null;
  if (bp) {
    const rc = mod._pdg_decode_file(p, bytes.length, bp, rowBytes * h);
    if (rc === 0) {
      out = { w, h, rowBytes, data: mod.HEAPU8.slice(bp, bp + rowBytes * h) };
    }
    mod._pdg_free(bp);
  }
  mod._pdg_free(p);
  return out;
}

/* ---------------- 位图转换 ---------------- */

const LUT = new Uint32Array(256 * 8);
for (let b = 0; b < 256; b++) {
  for (let k = 0; k < 8; k++) {
    // WASM 约定 1 = 白；RGBA 小端 0xAABBGGRR
    LUT[b * 8 + k] = ((b >> (7 - k)) & 1) ? 0xffffffff : 0xff000000;
  }
}

async function getBitmap(i) {
  if (state.bitmaps.has(i)) {
    touch(state.bitmapOrder, i);
    return state.bitmaps.get(i);
  }
  if (state.pending.has(i)) return state.pending.get(i);

  const job = (async () => {
    let pg = state.packed.get(i);
    if (pg) touch(state.packedOrder, i);
    else {
      pg = await decodePacked(i);
      if (!pg) return null;
      state.packed.set(i, pg);
      state.packedOrder.push(i);
      while (state.packedOrder.length > MAX_PACKED) {
        state.packed.delete(state.packedOrder.shift());
      }
    }
    const { w, h, rowBytes, data } = pg;
    const img = new ImageData(w, h);
    const buf = new Uint32Array(img.data.buffer);
    let o = 0;
    for (let y = 0; y < h; y++) {
      const base = y * rowBytes;
      for (let x = 0; x < w; x += 8) {
        const q = data[base + (x >> 3)] * 8;
        const n = (w - x) < 8 ? (w - x) : 8;
        for (let k = 0; k < n; k++) buf[o++] = LUT[q + k];
      }
    }
    const bm = await createImageBitmap(img);
    state.bitmaps.set(i, bm);
    state.bitmapOrder.push(i);
    while (state.bitmapOrder.length > MAX_BITMAP) {
      const old = state.bitmapOrder.shift();
      const v = state.bitmaps.get(old);
      if (v) { state.bitmaps.delete(old); try { v.close(); } catch (e) { /* ignore */ } }
    }
    return bm;
  })();

  state.pending.set(i, job);
  try { return await job; } finally { state.pending.delete(i); }
}

function touch(arr, i) {
  const k = arr.indexOf(i);
  if (k >= 0) { arr.splice(k, 1); arr.push(i); }
}

/* ---------------- 缩略图侧栏 ---------------- */

const sideEls = new Map();
const thumbPending = new Set();
let thumbQueue = [];
let thumbBusy = false;

/** 侧栏宽度 → 缩略图宽度 */
function thumbWidthFor(sideWidth) {
  return Math.max(64, Math.min(420, Math.round(sideWidth - 24)));
}

/** 一行缩略图的高度（图 + 页码） */
function rowH() {
  return Math.round(state.thumbW * 1.47) + 26;
}

function updateSideHeight() {
  const inner = $('#side-inner');
  if (inner) inner.style.height = (state.n * rowH() + 8) + 'px';
}

/** 改变缩略图尺寸：清空缓存与元素，等下次 renderSide 重建 */
function setThumbWidth(w) {
  w = Math.round(w);
  if (w === state.thumbW) return false;
  state.thumbW = w;
  for (const bm of state.thumbs.values()) { try { bm.close(); } catch (e) {} }
  state.thumbs.clear();
  state.thumbOrder = [];
  sideEls.forEach((el) => el.remove());
  sideEls.clear();
  thumbQueue = [];
  thumbPending.clear();
  return true;
}

function makeThumbBitmap(pg, tw) {
  const { w, h, rowBytes, data } = pg;
  const th = Math.max(8, Math.min(600, Math.round(tw * h / w)));
  const img = new ImageData(tw, th);
  const buf = new Uint32Array(img.data.buffer);
  for (let y = 0; y < th; y++) {
    const sy = Math.min(h - 1, Math.floor(y * h / th));
    const base = sy * rowBytes;
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(w - 1, Math.floor(x * w / tw));
      const bit = (data[base + (sx >> 3)] >> (7 - (sx & 7))) & 1;
      buf[y * tw + x] = bit ? 0xffffffff : 0xff000000;
    }
  }
  return createImageBitmap(img);
}

function thumbRange() {
  const sc = $('#side');
  const rh = rowH();
  const top = sc.scrollTop;
  const ch = sc.clientHeight || 1;
  return [
    Math.max(0, Math.floor(top / rh) - 1),
    Math.min(state.n - 1, Math.ceil((top + ch) / rh) + 1),
  ];
}

function ensureThumb(i) {
  if (state.thumbs.has(i) || thumbPending.has(i)) return;
  thumbPending.add(i);
  thumbQueue.push(i);
  pumpThumbs();
}

async function pumpThumbs() {
  if (thumbBusy) return;
  thumbBusy = true;
  try {
    while (thumbQueue.length) {
      const i = thumbQueue.shift();
      thumbPending.delete(i);
      const [a, b] = thumbRange();
      if (i < a || i > b) continue;          // 已经滚出视野，跳过
      const el = sideEls.get(i);
      if (!el) continue;
      let bm;
      try {
        const pg = state.packed.get(i) || await decodePacked(i);
        if (!pg) continue;
        if (!state.packed.has(i)) {
          state.packed.set(i, pg);
          state.packedOrder.push(i);
          while (state.packedOrder.length > MAX_PACKED) {
            state.packed.delete(state.packedOrder.shift());
          }
        } else {
          touch(state.packedOrder, i);
        }
        bm = await makeThumbBitmap(pg, state.thumbW);
      } catch (e) { continue; }
      state.thumbs.set(i, bm);
      state.thumbOrder.push(i);
      while (state.thumbOrder.length > 400) {
        const old = state.thumbOrder.shift();
        const v = state.thumbs.get(old);
        if (v) { state.thumbs.delete(old); try { v.close(); } catch (e) {} }
      }
      const canvas = el.querySelector('canvas');
      if (canvas) {
        canvas.width = bm.width;
        canvas.height = bm.height;
        canvas.getContext('2d').drawImage(bm, 0, 0);
      }
    }
  } finally {
    thumbBusy = false;
  }
}

function renderSide() {
  if (!state.sideOpen || !state.n) return;
  updateSideHeight();
  const [first, last] = thumbRange();
  const rh = rowH();
  for (const [i, el] of Array.from(sideEls)) {
    if (i < first || i > last) { el.remove(); sideEls.delete(i); }
  }
  for (let i = first; i <= last; i++) {
    if (sideEls.has(i)) continue;
    const el = document.createElement('div');
    el.className = 'thumb';
    el.style.top = (i * rh) + 'px';
    el.style.height = (rh - 6) + 'px';
    el.dataset.i = String(i);
    const c = document.createElement('canvas');
    c.width = state.thumbW;
    c.height = Math.round(state.thumbW * 1.47);
    const no = document.createElement('div');
    no.className = 'no';
    no.textContent = String(i + 1);
    el.appendChild(c);
    el.appendChild(no);
    el.addEventListener('click', () => goToPage(i + 1));
    $('#side-inner').appendChild(el);
    sideEls.set(i, el);
    if (state.thumbs.has(i)) {
      const bm = state.thumbs.get(i);
      const cv = el.querySelector('canvas');
      cv.width = bm.width;
      cv.height = bm.height;
      cv.getContext('2d').drawImage(bm, 0, 0);
    } else {
      ensureThumb(i);
    }
  }
  updateSideHighlight();
}

function updateSideHighlight() {
  if (!state.sideOpen) return;
  const rh = rowH();
  for (const [i, el] of sideEls) el.classList.toggle('cur', i === state.current);
  const sc = $('#side');
  const want = state.current * rh - sc.clientHeight / 2 + rh / 2;
  if (Math.abs(sc.scrollTop - want) > rh * 1.5) sc.scrollTop = Math.max(0, want);
}

/* ---------------- 阅读进度 ---------------- */

function bookFp() {
  if (!state.n) return '';
  return [state.n, state.files[0].name, state.files[state.n - 1].name, state.totalBytes].join('|');
}

let saveTimer = 0;
function saveProgress() {
  if (!state.n || !state.fp) return;
  try {
    localStorage.setItem(PROG_KEY, JSON.stringify({ fp: state.fp, idx: state.current, ts: Date.now() }));
  } catch (e) { /* 存不了就算了 */ }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveProgress, 500);
}

function loadProgress() {
  try {
    const raw = localStorage.getItem(PROG_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (v && v.fp === state.fp && Number.isInteger(v.idx) && v.idx >= 0 && v.idx < state.n) return v;
  } catch (e) { /* ignore */ }
  return null;
}

/* ---------------- 导出 PDF ---------------- */

const PDF_SCALE = 72 / 300;     // 300dpi 像素 → PDF 点
let exportBusy = false;

async function deflateBytes(u8) {
  const cs = new CompressionStream('deflate');
  const stream = new Blob([u8]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function packPage(pg) {
  const { w, h, rowBytes, data } = pg;
  const bpr = (w + 7) >> 3;
  const out = new Uint8Array(bpr * h);
  for (let y = 0; y < h; y++) {
    out.set(data.subarray(y * rowBytes, y * rowBytes + bpr), y * bpr);
  }
  return out;
}

function blankPacked(d) {
  const rowBytes = ((d.w + 31) >> 5) * 4;
  return { w: d.w, h: d.h, rowBytes, data: new Uint8Array(rowBytes * d.h) };
}

async function exportPdf() {
  if (!state.n) { setStatus('先打开一本书再导出'); return; }
  if (exportBusy) return;
  exportBusy = true;
  const btn = $('#export');
  btn.disabled = true;
  setProgress(0);

  const enc = new TextEncoder();
  const parts = [];
  let offset = 0;
  const objOff = {};
  const push = (u8) => { parts.push(u8); offset += u8.length; };
  const put = (s) => push(enc.encode(s));

  push(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]));
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const N = state.n;
  const total = 2 + 3 * N;
  const baseDims = state.dims[0];

  try {
    for (let i = 0; i < N; i++) {
      let pg = state.packed.get(i) || null;
      if (!pg) {
        try { pg = await decodePacked(i); } catch (e) { pg = null; }
      }
      if (!pg) pg = blankPacked(baseDims);

      const comp = await deflateBytes(packPage(pg));
      const pw = (pg.w * PDF_SCALE).toFixed(2);
      const ph = (pg.h * PDF_SCALE).toFixed(2);
      const pageNum = 3 + i * 3;
      const contNum = 4 + i * 3;
      const imgNum = 5 + i * 3;

      objOff[imgNum] = offset;
      put(`${imgNum} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${pg.w} /Height ${pg.h}`
        + ` /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode`
        + ` /Length ${comp.length} >>\nstream\n`);
      push(comp);
      put('\nendstream\nendobj\n');

      const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q\n`;
      objOff[contNum] = offset;
      put(`${contNum} 0 obj\n<< /Length ${content.length} >>\nstream\n${content}endstream\nendobj\n`);

      objOff[pageNum] = offset;
      put(`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}]`
        + ` /Resources << /XObject << /Im0 ${imgNum} 0 R >> >> /Contents ${contNum} 0 R >>\nendobj\n`);

      if ((i & 15) === 0 || i === N - 1) {
        setStatus(`导出 PDF ${i + 1} / ${N} 页（${Math.round(((i + 1) / N) * 100)}%）`);
        setProgress((i + 1) / N);
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    objOff[2] = offset;
    const kids = [];
    for (let i = 0; i < N; i++) kids.push(`${3 + i * 3} 0 R`);
    put(`2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${N} >>\nendobj\n`);

    objOff[1] = offset;
    put('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    const xrefOff = offset;
    put(`xref\n0 ${total + 1}\n`);
    put('0000000000 65535 f \n');
    for (let n = 1; n <= total; n++) {
      put(String(objOff[n] || 0).padStart(10, '0') + ' 00000 n \n');
    }
    put(`trailer\n<< /Size ${total + 1} /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`);

    const blob = new Blob(parts, { type: 'application/pdf' });
    const segs = (state.files[0].name || '').split(/[\\/]/);
    const base = segs.length > 1
      ? segs[0]
      : 'PDG-' + (segs[0] || '').replace(/\.pdg$/i, '');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = base + '.pdf';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    setStatus(`PDF 已导出 ${N} 页 · ${(blob.size / 1048576).toFixed(1)} MB`);
  } catch (e) {
    setStatus('导出失败：' + (e && e.message ? e.message : e));
  } finally {
    exportBusy = false;
    btn.disabled = false;
    setProgress(null);
  }
}

/* ---------------- 布局 ---------------- */

function computeLayout() {
  if (!state.n) return;
  const availW = Math.max(200, viewport.clientWidth - 40);
  const baseW = state.dims[0].w || 1000;

  if (state.fit === 'width') {
    state.zoom = Math.min(availW / baseW, 3);
  }
  state.widths = [];
  state.heights = [];
  state.tops = [];
  let y = GAP;
  let maxW = 0;
  for (let i = 0; i < state.n; i++) {
    const d = state.dims[i];
    const w = Math.round(d.w * state.zoom);
    const h = Math.round(d.h * state.zoom);
    state.widths.push(w);
    state.heights.push(h);
    state.tops.push(y);
    y += h + GAP;
    if (w > maxW) maxW = w;
  }
  spacer.style.height = (y - GAP + GAP) + 'px';
}

function findPageAt(y) {
  let lo = 0, hi = state.n - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (state.tops[mid] <= y) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  return ans;
}

/* ---------------- 渲染 ---------------- */

let renderRaf = 0;

function scheduleRender() {
  if (renderRaf) return;
  renderRaf = requestAnimationFrame(() => {
    renderRaf = 0;
    render();
  });
}

async function render() {
  if (!state.n) return;
  const top = viewport.scrollTop;
  const vh = viewport.clientHeight;
  const buf = vh * 1.2;

  let first = findPageAt(Math.max(0, top - buf));
  let last = findPageAt(top + vh + buf);

  for (const [i, el] of Array.from(state.els)) {
    if (i < first || i > last) { el.remove(); state.els.delete(i); }
  }

  state.current = findPageAt(top + vh * 0.35);
  if (!exportBusy) {
    setStatus(`第 ${state.current + 1} / ${state.n} 页 · 缩放 ${Math.round(state.zoom * 100)}%`);
  }
  updateSideHighlight();
  scheduleSave();

  for (let i = first; i <= last; i++) {
    if (state.els.has(i)) continue;
    const el = document.createElement('div');
    el.className = 'page';
    el.style.top = state.tops[i] + 'px';
    el.style.width = state.widths[i] + 'px';
    el.style.height = state.heights[i] + 'px';
    const ph = document.createElement('span');
    ph.className = 'ph';
    ph.textContent = `${i + 1} · 载入中…`;
    el.appendChild(ph);
    spacer.appendChild(el);
    state.els.set(i, el);

    getBitmap(i).then((bm) => {
      if (!bm || state.els.get(i) !== el) return;
      const c = document.createElement('canvas');
      c.width = bm.width;
      c.height = bm.height;
      c.getContext('2d').drawImage(bm, 0, 0);
      el.textContent = '';
      el.appendChild(c);
    });
  }

  // 预取下一屏
  for (let i = last + 1; i <= Math.min(last + 2, state.n - 1); i++) {
    getBitmap(i);
  }
}

/* ---------------- 载入 ---------------- */

function isPdg(name) { return /\.pdg$/i.test(name); }

async function loadFromEntries(entries) {
  setStatus('正在扫描拖入的内容…');
  setProgress('indet');
  const picked = [];
  async function walk(entry, prefix) {
    if (entry.isFile) {
      if (isPdg(entry.name)) picked.push({ name: prefix + entry.name, entry });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const e of batch) await walk(e, prefix + entry.name + '/');
      } while (batch.length);
    }
  }
  for (const e of entries) await walk(e, '');
  const files = await Promise.all(picked.map(async (p) => {
    const f = await new Promise((res, rej) => p.entry.file(res, rej));
    return { name: f.name, file: f };
  }));
  await startBook(files);
}

async function loadFromFileList(list) {
  const all = Array.from(list || []);
  setStatus(`正在读取文件夹（${all.length} 个文件）…`);
  setProgress('indet');
  const pdg = all.filter((f) => isPdg(f.name) || isPdg(f.webkitRelativePath || ''));
  const picked = pdg.length ? pdg : all;   // 没有 .pdg 后缀就全都试一遍
  const ext = {};
  for (const f of all) {
    const m = /\.([^.\\/]+)$/.exec(f.name);
    const k = m ? m[1].toLowerCase() : '(无后缀)';
    ext[k] = (ext[k] || 0) + 1;
  }
  const top = Object.entries(ext).sort((a, b) => b[1] - a[1]).slice(0, 4)
    .map(([k, v]) => `${k}×${v}`).join(' ');
  try {
    if (!picked.length) {
      setStatus(`选了 ${all.length} 个文件，但里面没有 .pdg：${top}`);
      setProgress(null);
      return;
    }
    await startBook(picked.map((f) => ({ name: f.webkitRelativePath || f.name, file: f })));
  } catch (err) {
    setStatus(`载入失败：${err && err.message ? err.message : err}（${all.length} 个文件 / ${picked.length} 个候选，${top}）`);
    setProgress(null);
    console.error(err);
  }
}

function naturalCompare(a, b) {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
}

async function startBook(files) {
  if (!files || !files.length) { setStatus('没有找到 .pdg 文件'); setProgress(null); return; }
  files.sort((a, b) => naturalCompare(a.name, b.name));

  state.files = files;
  state.n = files.length;
  state.packed.clear(); state.packedOrder = [];
  for (const bm of state.bitmaps.values()) { try { bm.close(); } catch (e) {} }
  state.bitmaps.clear(); state.bitmapOrder = [];
  state.els.forEach((el) => el.remove());
  state.els.clear();
  state.pending.clear();
  $('#hint').style.display = 'none';

  // 只读首页拿尺寸，其余文件等翻到再读——避免在网络盘上等几十秒
  setStatus(`正在载入 ${state.n} 页…`);
  let dims = null;
  let firstOk = 0;
  for (let i = 0; i < Math.min(8, state.n); i++) {
    try {
      const buf = await readFile(i);
      const h = hdr(buf);
      if (h.w && h.h && h.f !== 0xff) { dims = { w: h.w, h: h.h }; firstOk = i; break; }
    } catch (e) { /* 读不到就试下一页 */ }
  }
  if (!dims) { setStatus(`${state.n} 个文件里没有能识别的 PDG`); setProgress(null); return; }

  state.dims = new Array(state.n).fill(dims);
  state.totalBytes = files.reduce((a, f) => a + (f.file && f.file.size ? f.file.size : 0), 0);
  state.fp = bookFp();
  state.fit = 'width';
  computeLayout();

  const saved = loadProgress();
  const start = saved ? saved.idx : firstOk;
  viewport.scrollTop = state.tops[start];
  updateSideHeight();
  if (state.sideOpen) renderSide();

  await render();
  const mb = (state.totalBytes / 1048576).toFixed(1);
  setStatus(`${state.n} 页 · ${mb} MB · ${dims.w}×${dims.h}`
    + (saved ? ` · 已回到第 ${saved.idx + 1} 页` : ''));
  setProgress(null);
  $('#export').disabled = false;
}

/* ---------------- 交互 ---------------- */

function setZoom(z) {
  state.zoom = Math.min(Math.max(z, 0.05), 4);
  state.fit = 'manual';
  const keep = state.current;
  computeLayout();
  state.els.forEach((el) => el.remove());
  state.els.clear();
  viewport.scrollTop = Math.max(0, state.tops[keep] - 20);
  render();
}

function fitWidth() {
  state.fit = 'width';
  const keep = state.current;
  computeLayout();
  state.els.forEach((el) => el.remove());
  state.els.clear();
  viewport.scrollTop = Math.max(0, state.tops[keep] - 20);
  render();
}

function goToPage(p) {
  if (!state.n) return;
  const i = Math.min(Math.max(1, p), state.n) - 1;
  viewport.scrollTop = state.tops[i];
  render();
}

/* ---------------- 侧栏宽度 ---------------- */

const SIDE_KEY = 'pdg.reader.sideW';
let sideW = 148;
try {
  const v = parseInt(localStorage.getItem(SIDE_KEY), 10);
  if (v >= 96 && v <= 520) sideW = v;
} catch (e) { /* ignore */ }

function applySideSize() {
  const side = $('#side');
  if (!side) return;
  side.style.width = state.sideOpen ? sideW + 'px' : '0px';
  const inner = $('#side-inner');
  if (inner) inner.style.width = sideW + 'px';
}

function closeBook() {
  state.n = 0;
  state.files = [];
  state.current = 0;
  state.packed.clear(); state.packedOrder = [];
  for (const bm of state.bitmaps.values()) { try { bm.close(); } catch (e) {} }
  state.bitmaps.clear(); state.bitmapOrder = [];
  for (const bm of state.thumbs.values()) { try { bm.close(); } catch (e) {} }
  state.thumbs.clear(); state.thumbOrder = [];
  state.pending.clear();
  state.els.forEach((el) => el.remove());
  state.els.clear();
  sideEls.forEach((el) => el.remove());
  sideEls.clear();
  spacer.style.height = '0px';
  viewport.scrollTop = 0;
  $('#hint').style.display = '';
  $('#export').disabled = true;
  $('#goto').value = '';
  setStatus('');
  setProgress(null);
}

function initUI() {
  $('#close-book').addEventListener('click', closeBook);

  const sp = $('#splitter');
  let dragging = false;
  let x0 = 0;
  let w0 = 0;
  let baseThumb = 96;
  state.thumbW = thumbWidthFor(sideW);
  sp.addEventListener('mousedown', (e) => {
    if (!state.sideOpen) return;
    dragging = true;
    x0 = e.clientX;
    w0 = sideW;
    baseThumb = state.thumbW;
    sp.classList.add('active');
    $('#side').classList.add('resizing');
    document.body.classList.add('resizing');
    const inner = $('#side-inner');
    inner.style.transformOrigin = 'top center';
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    sideW = Math.max(96, Math.min(520, w0 + (e.clientX - x0)));
    applySideSize();
    const f = thumbWidthFor(sideW) / baseThumb;
    $('#side-inner').style.transform = `scale(${f})`;
    state.els.forEach((el) => el.remove());
    state.els.clear();
    computeLayout();
    scheduleRender();
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    sp.classList.remove('active');
    $('#side').classList.remove('resizing');
    document.body.classList.remove('resizing');
    const inner = $('#side-inner');
    inner.style.transform = '';
    try { localStorage.setItem(SIDE_KEY, String(sideW)); } catch (e) { /* ignore */ }
    setThumbWidth(thumbWidthFor(sideW));
    updateSideHeight();
    renderSide();
    updateSideHighlight();
  });

  $('#side').addEventListener('transitionend', (e) => {
    if (e.propertyName !== 'width') return;
    state.els.forEach((el) => el.remove());
    state.els.clear();
    computeLayout();
    scheduleRender();
  });

  $('#toggle-side').addEventListener('click', () => {
    state.sideOpen = !state.sideOpen;
    $('#app').classList.toggle('side-open', state.sideOpen);
    applySideSize();
    if (state.sideOpen) {
      setThumbWidth(thumbWidthFor(sideW));
      updateSideHeight();
      renderSide();
      updateSideHighlight();
    }
    state.els.forEach((el) => el.remove());
    state.els.clear();
    computeLayout();
    viewport.scrollTop = state.tops[state.current] || 0;
    scheduleRender();
  });

  let sideRaf = 0;
  $('#side').addEventListener('scroll', () => {
    if (sideRaf) return;
    sideRaf = requestAnimationFrame(() => { sideRaf = 0; renderSide(); });
  }, { passive: true });

  window.addEventListener('beforeunload', saveProgress);

  $('#pick-folder').addEventListener('click', () => $('#folder-input').click());
  $('#pick-files').addEventListener('click', () => $('#files-input').click());
  $('#folder-input').addEventListener('change', (e) => loadFromFileList(e.target.files));
  $('#files-input').addEventListener('change', (e) => loadFromFileList(e.target.files));
  $('#zoom-in').addEventListener('click', () => setZoom(state.zoom * 1.15));
  $('#zoom-out').addEventListener('click', () => setZoom(state.zoom / 1.15));
  $('#fit').addEventListener('click', fitWidth);
  $('#export').addEventListener('click', exportPdf);
  $('#goto').addEventListener('change', (e) => goToPage(parseInt(e.target.value, 10) || 1));
  $('#goto').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      goToPage(parseInt(e.target.value, 10) || 1);
      e.target.blur();
    }
  });

  viewport.addEventListener('scroll', scheduleRender, { passive: true });
  window.addEventListener('resize', () => { computeLayout(); scheduleRender(); });

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if (e.key === 'PageDown' || e.key === ' ') { e.preventDefault(); viewport.scrollBy({ top: viewport.clientHeight * 0.9 }); }
    else if (e.key === 'PageUp') { e.preventDefault(); viewport.scrollBy({ top: -viewport.clientHeight * 0.9 }); }
    else if (e.key === 'Home') { e.preventDefault(); goToPage(1); }
    else if (e.key === 'End') { e.preventDefault(); goToPage(state.n); }
    else if (e.key === '+' || e.key === '=') setZoom(state.zoom * 1.15);
    else if (e.key === '-') setZoom(state.zoom / 1.15);
    else if (e.key === '0') fitWidth();
  });

  const drop = $('#drop');
  viewport.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('on'); });
  viewport.addEventListener('dragleave', () => drop.classList.remove('on'));
  viewport.addEventListener('drop', async (e) => {
    e.preventDefault();
    drop.classList.remove('on');
    if (!ready) return;
    const items = e.dataTransfer.items;
    const entries = [];
    if (items && items.length) {
      for (const it of items) {
        const en = it.webkitGetAsEntry && it.webkitGetAsEntry();
        if (en) entries.push(en);
      }
    }
    if (entries.length) await loadFromEntries(entries);
    else await loadFromFileList(e.dataTransfer.files);
  });
}

initUI();
const wasmReady = initWasm().catch((e) => setStatus('WASM 载入失败：' + e.message));

// 仅用于构建期自测：内嵌若干页数据直接跑通「解码 → 位图 → 画布」
if (typeof SELFTEST_B64 === 'string' && location.hash === '#selftest') {
  wasmReady.then(async () => {
    let list;
    try { list = JSON.parse(SELFTEST_B64); } catch (e) { list = [SELFTEST_B64]; }
    const files = list.map((b64, k) => {
      const b = b64ToBytes(b64);
      return {
        name: String(k + 1).padStart(6, '0') + '.pdg',
        file: { arrayBuffer: async () => b.buffer, size: b.length },
      };
    });
    await startBook(files);
  });
}
