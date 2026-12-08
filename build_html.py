"""把 WASM 解码器 + 胶水 + 阅读器打包成一个单文件 HTML。"""
import base64
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'PDGViewer.html')

with open(os.path.join(HERE, 'pdg-decoder.wasm'), 'rb') as f:
    wasm_b64 = base64.b64encode(f.read()).decode('ascii')

with open(os.path.join(HERE, 'pdg-decoder.js'), encoding='utf-8') as f:
    glue = f.read()
# 去掉 ESM 导出语句，因为要内联进同一个 module 作用域
glue = re.sub(r'\s*export\s+default\s+createPDGModule\s*;?', '', glue)
glue = re.sub(r'^\s*export\s+\{[^}]*\}\s*;?', '', glue)

with open(os.path.join(HERE, 'web', 'app.js'), encoding='utf-8') as f:
    app = f.read()
with open(os.path.join(HERE, 'web', 'style.css'), encoding='utf-8') as f:
    css = f.read()

html = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PDG 阅读器</title>
<style>
{css}
</style>
</head>
<body>
<div id="app">
  <div id="bar">
    <span class="title">PDG 阅读器</span>
    <button id="toggle-side">目录</button>
    <button id="pick-folder" class="primary" disabled>打开书目录</button>
    <button id="pick-files" disabled>选择文件</button>
    <button id="export" disabled>导出 PDF</button>
    <span class="spacer"></span>
    <button id="zoom-out">-</button>
    <button id="fit">适应宽度</button>
    <button id="zoom-in">+</button>
    <label class="goto">跳转到 <input type="number" id="goto" min="1"> 页</label>
    <button id="close-book">关闭</button>    <span id="status">正在载入解码器…</span>
    <div id="progress"><i id="progress-fill"></i></div>
  </div>
  <div id="main">
    <div id="side"><div id="side-inner"></div></div>
    <div id="splitter"></div>
    <div id="viewport">
      <div id="spacer"></div>
      <div id="hint">
        <h2>把整本书的文件夹拖进来</h2>
        <p>直接拖文件夹最省事，不会弹「上传」提示</p>
        <p>或者点「打开书目录」选择 .pdg 所在的文件夹（Chrome 的「上传」提示只是警告，文件不会离开本机）</p>
        <p style="font-size:12px;color:#6d7178">支持 00H / 02H 格式 · 全部在本机解码，不联网</p>
      </div>
      <div id="drop">松开以载入这堆 .pdg</div>
    </div>
  </div>
</div>

<input type="file" id="folder-input" webkitdirectory multiple style="display:none">
<input type="file" id="files-input" multiple accept=".pdg" style="display:none">

<script type="module">
{glue}

const WASM_B64 = "{wasm_b64}";

{app}
</script>
</body>
</html>
"""

with open(OUT, 'w', encoding='utf-8') as f:
    f.write(html)

print(f'已生成 {OUT}')
print(f'  大小 {os.path.getsize(OUT)/1024:.1f} KB')
print(f'  wasm base64 {len(wasm_b64)/1024:.1f} KB, 胶水 {len(glue)/1024:.1f} KB')
