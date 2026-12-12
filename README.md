# 悠GBA 网页版

悠GBA 网页版无需安装，打开浏览器就能玩 GBA、GB 和 GBC 游戏。支持触屏和键盘操作、即时存档，倍速游玩时也可保持音频原速。

## 开始玩

1. 点击「载入游戏 → 选择游戏文件」，打开自己准备的 `.gba`、`.gb`、`.gbc`，或包含这些文件的 ZIP、7z、RAR 压缩包。发布包不附带 ROM 或 BIOS。
2. 游戏载入后自动开始。有自动存档时会尝试恢复上次进度。
3. 可用键盘、触屏按键或实体手柄操作。在菜单里选择「键盘设置」可修改键位，「触控设置」可调整屏幕按键的位置和大小。

「从链接导入」支持允许浏览器跨域读取的直链，也支持蓝奏云、小飞机盘的单文件分享。7z 和 RAR 会自动载入第一个可用的 ROM，界面显示压缩包名；仅支持非加密、非分卷的压缩包。压缩包和单个 ROM 分别最多 64 MiB，解压总量最多 256 MiB。

## 操作和倍速

| 按键 | 默认键位 |
| --- | --- |
| 方向 | 方向键 |
| A / B | Z / X |
| L / R（GBA） | A / S |
| SELECT | 反斜杠（`\`） |
| START | Enter |

- **倍速**：默认 1×，可选 0.2×～6× 或「不限制」。实际速度取决于设备性能。点击游戏画面上方的 FPS 可切换为实测倍速（`Speed Nx`），暂停或停止时不显示。
- **保持音频速度**：默认开启。倍速游玩时，已适配的游戏可让背景音乐保持原速；未识别的音频驱动沿用普通倍速音频。
- **画面**：GB/GBC 使用 160 × 144 游戏画面，不显示 SGB 边框。WebGL 不可用时回退到 Canvas 2D。

## 存档与备份

游戏内存档（`.sav`）和即时存档保存在当前浏览器中，不会跨设备自动同步。

| 游戏类型 | 快速存档 | 普通存档 | 自动存档 |
| --- | --- | --- | --- |
| GBA（沿用安卓版槽位） | `.ss0` | `.ss1`～`.ss9` | `.ss10` |
| GB / GBC（沿用 PC 版槽位） | 无独立槽 | `.ss1`～`.ss9` | `.ss0` |

- 「即时存档」可保存、载入和删除各手动槽。暂停、切到后台或切换游戏时会尝试写入自动档，不能保证关页时来得及写入。
- 「导出存档」把当前游戏已有的存档打包为 `<游戏名>_save.zip`。切换设备、浏览器或网站地址之前，建议先导出一份。
- 「导入存档」前先载入对应游戏。ZIP 只导入与当前游戏名匹配的条目；单个即时存档会直接恢复游戏，想保留在槽位里需再手动保存。
- GBA 支持 ZIP、`.sav`、`.ss0`～`.ss10` 及部分第三方即时存档格式（如 `.sgm`、`.sna`、`.stat`、`.sst`、`.gsv`、`.sps`、`.xps`、`.st0`～`.st10`）。GB/GBC 支持同一份 ROM 的 PC 版 PNG 及原始即时存档，导出使用 PC 版 PNG 结构。能否读入取决于格式和游戏版本。

## 部署和本地预览

将同一版发布包完整放到静态站点目录，不要移动 `index.html`、`js/`、`mgba/` 等文件的相对位置。正式站点建议使用 HTTPS；服务器需要正确返回 JavaScript 和 WebAssembly（`application/wasm`）。

本地预览时，在发布包目录运行：

```bash
python -m http.server 8087
```

打开 [http://localhost:8087/](http://localhost:8087/)，不要直接双击 `index.html`。

更新站点时先上传资源，最后替换 `index.html`。建议对首页使用 `Cache-Control: no-cache`；若使用 CDN，缓存键要保留查询参数 `v`。如果仍看到旧版本，先强制刷新，不要清除站点数据，以免丢失存档。

## 接入自己的页面

通过 HTTP(S) 引用同一版的 `mgba/mgba.core.js`、`mgba/mgba.js` 和 `mgba/mgba.wasm`。下面的函数接收用户选择的 ROM 文件和用于显示游戏的 `canvas`：

```js
import { createMgbaCore } from './mgba/mgba.core.js';

async function startRom(file, canvas) {
  const core = await createMgbaCore({
    canvas,
    rom: new Uint8Array(await file.arrayBuffer()),
    bios: null,
    jsUrl: new URL('./mgba/mgba.js', document.baseURI).href,
    wasmUrl: new URL('./mgba/mgba.wasm', document.baseURI).href,
    storagePath: 'mgba/example',
    settingsKey: 'yogba-example',
    persist: false,
    options: { system: 'auto' }
  });
  core.start();
  return core;
}
```

| 接口 | 用途 |
| --- | --- |
| `pause()`、`resume()`、`reset()`、`destroy()` | 控制运行；换游戏前先 `await core.destroy()` |
| `resumeAudio()` | 由宿主页面在用户点击等操作中调用，恢复音频 |
| `setSpeed(multiplier)`、`setKeepAudioSpeed(enabled)`、`setControls(mapping)` | 设置倍速、音频保速和输入 |
| `saveState()` / `loadState(bytes)` | 读写核心原始即时存档 |
| `exportBattery()` / `importBattery(bytes)`、`persistSram()` | 读写电池存档或手动保存到浏览器 |

启用持久化时，设 `persist: true`，为每款游戏提供独立的 `storagePath` 和 `gameName`。ZIP 可用 `extractRom(bytes)` 提取；7z 和 RAR 可调用 `js/archive-rom.js` 的 `openArchiveRom(file)`。
