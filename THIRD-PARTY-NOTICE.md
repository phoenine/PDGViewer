# 第三方组件说明

## pdg-decoder.wasm / pdg-decoder.js

本项目的 PDG 解码能力来自下面这两个文件，它们**不是本项目的代码**：

- 来源：<https://pdg-viewer.pages.dev/>
- 抓取日期：2026-12-08
- `pdg-decoder.wasm`：16,650 字节
  SHA-256 `89c5c1f2f2682b24e23034c592fc6639cb2a3885fe32a9c35105b2fd9650c225`
- `pdg-decoder.js`：11,513 字节
  SHA-256 `0ddd1ebeefdd946acd8397e9aeedc798f2123e9f851f5de0c1b22ae5defaa2a8`

它是 Emscripten 编译产物，原始 C 源码未公开，因此本项目无法修改其解码逻辑，只能整段替换。

### 使用限制

- 个人阅读用途没有问题。
- **分发、商用或再发布前，请先联系原作者取得许可。**
- 本项目自身的许可（如果有）不覆盖这两个文件。

### 校验

文件是静态的，不会自动更新。想确认是否被替换，比对上面的哈希：

```bash
sha256sum pdg-decoder.wasm pdg-decoder.js
```

### 已知行为

- 支持 00H / 02H 两种 PDG 变体；其他变体返回错误码。
- 输出的位图是 **1 = 白**（与常见 1bpp 相反），转换 PBM / PNG / PDF 时需要反相。
