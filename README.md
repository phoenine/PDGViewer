# PDGViewer

超星 PDG（00H / 02H）格式的**单文件网页阅读器**，外加一套批量转 PDF 的命令行工具。

阅读器就是 `PDGViewer.html` 这一个文件（约 68 KB），双击打开即可用：不联网、不安装、无依赖，拷到 U 盘也能跑。

![界面](docs/screenshot.png)

---

## 为什么是单文件

PDG 是一页一个文件的扫描件格式，一本几百页的书就是几百个 `.pdg`。常见做法是逐页转换，但这里换了思路：

- 解码器是 16 KB 的 WebAssembly，直接内嵌进 HTML
- 打开时只读**第一页**就出图，其余页翻到再读
- 于是「打开一本 1200 页的书」和「打开一页」耗时几乎一样

实测：单页解码约 34 ms，整本 480 页后台补齐约 17 秒。

---

## 使用

1. 双击 `PDGViewer.html`（Chrome / Edge）
2. 点「打开书目录」，或直接把整本书的文件夹拖进窗口
3. 上下滚动读整本

> 用「打开书目录」时 Chrome 会提示「是否将 N 个文件上传到此站点」。那只是选择文件夹的例行警告，文件不会离开本机。拖文件夹进去则不会弹。

### 功能

| 功能 | 说明 |
|---|---|
| 整本连续滚动 | 按需解码，首屏只等一页 |
| 目录侧栏 | 缩略图随侧栏宽度缩放，点击跳页，当前页高亮 |
| 侧栏拖宽 | 拖中间分隔条，96–520px，宽度会被记住 |
| 阅读进度 | 自动保存，重开同一本书回到上次那页 |
| 缩放 | `+` / `-` /「适应宽度」 |
| 跳页 | 工具栏「跳转到 __ 页」，回车即跳 |
| 导出 PDF | 纯前端拼装，无需联网 |
| 关闭 | 回到初始界面（保留阅读进度） |

### 快捷键

`PageUp` / `PageDown`（或空格）翻屏，`Home` / `End` 跳首尾，`+` / `-` 缩放，`0` 适应宽度。

---

## 重新构建

改完 `web/app.js`、`web/style.css` 或换了 WASM 之后：

```bash
python build_html.py
```

它把 `pdg-decoder.wasm`（base64）、`pdg-decoder.js`（Emscripten 胶水）、`web/app.js`、`web/style.css` 拼成一个自包含 HTML。

---

## 命令行：批量转 PDF

```bash
# 1. 整本解码成 PBM（1bpp 位图）
node decode.mjs --dir "D:\书\某本书" .\out-pbm

# 2. 合成 PDF
python make_pdf.py .\out-pbm "某本书.pdf"
```

- `decode.mjs` 调同样的 WASM 解码器，约 25–30 页/秒
- `make_pdf.py` 用 Pillow 写 PDF，mode `1` 以 CCITT G4 嵌入，体积小
- 中间 PBM 每页 0.5–0.9 MB，转完记得清理

---

## 关于 PDG 格式的一个结论

网上流传的一份[格式规范](https://blog.linshuang.info/posts/pdg-file-format-spec/)描述的是标准 T.4 风格的 2D 位流。但我拿真实的书验证过，**对不上**：

- 自己按规范写的 T.4 解码器，第 5 行就崩
- 把解密后的数据交给 libtiff 解，同样在第 5 行报 `Bad code word`
- G3 1D / G3 2D / RLE、128 种位偏移，全部解不出

超星的编码器在行结束判定等细节上有厂商特化，靠公开文档复刻不出来。所以这个项目不复刻算法，而是直接调用参考实现的 WebAssembly。

`pdg-decoder.wasm` 的来源、哈希与使用限制见 [THIRD-PARTY-NOTICE.md](THIRD-PARTY-NOTICE.md)。

---

## 已知限制

1. **只支持 00H / 02H**。`6xH`、`AxH` 等变体和账号绑定的书解不了。
2. **进度记忆依赖浏览器**。Chrome 在 `file://` 下实测可用；隐私模式或换浏览器可能失效，那时只是记不住进度，不影响阅读。
3. **导出的 PDF 比命令行版大**。浏览器端没有 CCITT G4 编码器，只能用 Flate，约 46 KB/页；命令行版 20–40 KB/页。
4. **导出要整本解码**。480 页约 17 秒，1200 页约 45 秒，期间别关页面。
5. **页面尺寸不一致时**，阅读器统一按首页比例排版，个别页会被轻微拉伸；命令行转 PDF 则保留原始尺寸。

---

## 目录结构

| 路径 | 说明 |
|---|---|
| `PDGViewer.html` | 成品，单文件阅读器 |
| `build_html.py` | 打包脚本 |
| `web/app.js`、`web/style.css` | 阅读器源码 |
| `pdg-decoder.wasm`、`pdg-decoder.js` | 第三方解码器（见 NOTICE） |
| `decode.mjs` | 批量解码成 PBM |
| `make_pdf.py` | PBM → PDF |
| `docs/screenshot.png` | 界面截图 |

---

## 许可

本仓库自有代码采用 [MIT License](LICENSE)。

`pdg-decoder.wasm` 与 `pdg-decoder.js` 是第三方组件，**不在 MIT 覆盖范围内**，来源、哈希与使用限制见 [THIRD-PARTY-NOTICE.md](THIRD-PARTY-NOTICE.md)。
