/**
 * The running emulator, without the contract around it: one mGBA module, its audio
 * graph, input, picture and battery RAM. `mgba.sdk.ts` wraps it in the wasm-gaming
 * contract (MgbaSDK / MgbaPlay); nothing here is public API.
 *
 * Moved out of the 0.1 `load()` as it was — the loop, the audio clock, the input and
 * the live settings did not change with the contract.
 */
import { bindConfig, createSettingsStore, } from './mgba.config.js';
import { coerceOptionValue, DEFAULT_MGBA_OPTIONS, MGBA_ENGINE_OPTIONS, MGBA_GB_MODEL_VALUES, MGBA_LOG_LEVEL_IDS, MGBA_PLATFORM_IDS, } from './mgba.options.js';
import { isZip, listEntries, readEntry } from './mgba.zip.js';
/** `enum mPlatform` values, as reported by `_mgbawasm_platform()`. */
const PLATFORM_GBA = 0;
const PLATFORM_GB = 1;
/** Numeric ids `mgbawasm_set_idle_optimization()` takes. */
const IDLE_IDS = { ignore: 0, remove: 1, detect: 2 };
/**
 * Bit index of each control, matching `enum GBAKey` in mGBA. The Game Boy core
 * numbers its first eight keys the same way, so one mask drives both; the L/R
 * bits are ignored while a Game Boy ROM is running.
 */
const KEY_BITS = {
    a: 0,
    b: 1,
    select: 2,
    start: 3,
    right: 4,
    left: 5,
    up: 6,
    down: 7,
    r: 8,
    l: 9,
};
/**
 * Default keyboard bindings (KeyboardEvent.code → control). X/Z sit where A/B
 * do on the handheld: A is the right-hand button, B the left one.
 */
export const DEFAULT_KEYMAP = {
    'p1.up': 'ArrowUp',
    'p1.down': 'ArrowDown',
    'p1.left': 'ArrowLeft',
    'p1.right': 'ArrowRight',
    'p1.a': 'KeyX',
    'p1.b': 'KeyZ',
    'p1.l': 'KeyA',
    'p1.r': 'KeyS',
    'p1.start': 'Enter',
    'p1.select': 'ShiftRight',
};
/**
 * AudioWorklet processor: an SPSC float ring fed int16 chunks, resampling on
 * the way out.
 *
 * The resampling is here rather than in the SDK because these cores emit at a
 * rate the SDK does not choose and cannot pin: 131072 Hz on Game Boy, and 32768
 * or 65536 Hz on GBA depending on what the running game has written to
 * SOUNDBIAS. A `rate` message retunes the read cursor mid-stream, so a game
 * changing resolution is a ratio change and not a glitch.
 *
 * `consumed` is reported in *source* frames — that is the unit the SDK's pacing
 * arithmetic works in, since that is what the core produces.
 */
const WORKLET_SOURCE = `
class MgbaSink extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 131072; // source frames; covers 90ms at 8x even at 131072 Hz
    this.buf = new Float32Array(this.cap * 2);
    this.pos = 0; // fractional read cursor, in source frames
    this.w = 0;   // source frames written
    this.ratio = 1;
    this.lastPost = 0;
    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg && msg.reset !== undefined) {
        this.generation = msg.reset;
        this.pos = this.w = this.lastPost = 0;
        this.buf.fill(0);
        return;
      }
      if (msg && msg.rate) {
        this.ratio = msg.rate / sampleRate;
        return;
      }
      const s = msg; // Int16Array, interleaved stereo
      const frames = s.length >> 1;
      for (let i = 0; i < frames; i++) {
        if (this.w - this.pos >= this.cap) break; // full: drop excess
        const idx = (this.w % this.cap) * 2;
        this.buf[idx] = s[i * 2] / 32768;
        this.buf[idx + 1] = s[i * 2 + 1] / 32768;
        this.w++;
      }
    };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const n = L.length;
    for (let i = 0; i < n; i++) {
      // One source frame must be left past the cursor to interpolate against.
      if (this.pos + 1 < this.w) {
        const base = Math.floor(this.pos);
        const frac = this.pos - base;
        const a = (base % this.cap) * 2;
        const b = ((base + 1) % this.cap) * 2;
        L[i] = this.buf[a] + (this.buf[b] - this.buf[a]) * frac;
        R[i] = this.buf[a + 1] + (this.buf[b + 1] - this.buf[a + 1]) * frac;
        this.pos += this.ratio;
      } else {
        L[i] = 0;
        R[i] = 0;
      }
    }
    const consumed = Math.floor(this.pos);
    // Slow playback still needs timely feedback to refill the audio queue.
    const reportEvery = Math.max(1, Math.min(1024, sampleRate * this.ratio * 0.02));
    if (consumed - this.lastPost >= reportEvery) {
      this.port.postMessage({ consumed, generation: this.generation || 0 });
      this.lastPost = consumed;
    }
    return true;
  }
}
registerProcessor('mgba-sink', MgbaSink);
`;
const scriptLoadCache = new Map();
function loadClassicScriptOnce(src) {
    const cached = scriptLoadCache.get(src);
    if (cached)
        return cached;
    const p = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`mgba: failed to load script: ${src}`));
        document.head.appendChild(script);
    });
    scriptLoadCache.set(src, p);
    return p;
}
async function opfsDir(path, create) {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory)
        return null;
    try {
        let dir = await navigator.storage.getDirectory();
        for (const segment of path.split('/').filter(Boolean)) {
            dir = await dir.getDirectoryHandle(segment, { create });
        }
        return dir;
    }
    catch (error) {
        if (!create && error instanceof DOMException && error.name === 'NotFoundError')
            return null;
        throw error;
    }
}
/** Copy bytes into the WASM heap; returns the pointer (caller frees). */
function heapAlloc(mod, bytes) {
    const ptr = mod._malloc(bytes.length);
    if (!ptr)
        throw new Error('mgba: out of memory');
    mod.HEAPU8.set(bytes, ptr);
    return ptr;
}
const SAVE_FORMATS = {
    state: 0, gogba: 1, sgm: 2, sna: 3, stat: 4, myboy: 5, linkboy: 6,
    sav: 7, sharkport: 8, gsv: 9,
};
/** Default gamepad buttons (standard mapping) per control. */
export const DEFAULT_PADMAP = Object.freeze({
    a: 0,
    b: 1,
    l: 4,
    r: 5,
    select: 8,
    start: 9,
    up: 12,
    down: 13,
    left: 14,
    right: 15,
});
/** Select only supported cartridge files; never treat an archive attachment as a ROM. */
export async function extractRom(bytes, archive = isZip(bytes)) {
    if (!archive)
        return { bytes };
    const entry = listEntries(bytes).find((candidate) => /\.(gba|gbc?)$/i.test(candidate.name) && !/(^|[\\/])(?:__MACOSX[\\/]|\._)/.test(candidate.name) && candidate.uncompressedSize > 0);
    if (!entry)
        throw new Error('ZIP 中没有可加载的 .gba、.gb 或 .gbc 游戏文件');
    return { bytes: await readEntry(bytes, entry), name: entry.name };
}
async function instantiateMgbaModule(jsUrl, wasmUrl) {
    await loadClassicScriptOnce(jsUrl);
    const factory = globalThis.createMgbaModule;
    if (typeof factory !== 'function') {
        throw new Error('mgba: unable to initialize runtime module from mgba.js');
    }
    return factory({
        locateFile(path) {
            return path.endsWith('.wasm') ? wasmUrl : new URL(path, jsUrl).href;
        },
    });
}
const preloadedModules = new Map();
export async function preloadMgbaCore(jsUrl, wasmUrl) {
    const key = JSON.stringify([jsUrl, wasmUrl]);
    let pending = preloadedModules.get(key);
    if (!pending) {
        pending = instantiateMgbaModule(jsUrl, wasmUrl);
        preloadedModules.set(key, pending);
    }
    try {
        await pending;
    }
    catch (error) {
        if (preloadedModules.get(key) === pending)
            preloadedModules.delete(key);
        throw error;
    }
}
export async function createMgbaCore(init) {
    const rawRom = init.rom;
    // Cartridge dumps circulate zipped far more often than not, and this build
    // carries no libzip, so the archive is opened here instead.
    const { bytes: romBytes } = await extractRom(rawRom);
    const biosBytes = init.bios;
    const settingsStore = createSettingsStore(init.settingsKey);
    const requested = init.options;
    // This package's defaults, then the player's persisted menu tweaks, then
    // whatever the host asked for explicitly — a caller-supplied option is a
    // deliberate choice and outranks the last session.
    const opts = { ...DEFAULT_MGBA_OPTIONS, logLevel: 'off' };
    // The same object seen by key, which is what the live config writes through:
    // the loop reads `opts` every frame, so a menu change is picked up with no
    // further plumbing.
    const state = opts;
    const persisted = settingsStore.load();
    for (const option of MGBA_ENGINE_OPTIONS) {
        const stored = persisted[option.key];
        if (stored !== undefined)
            state[option.key] = stored;
        const asked = requested[option.key];
        if (asked === undefined)
            continue;
        const value = coerceOptionValue(option, asked);
        if (value !== undefined)
            state[option.key] = value;
    }
    const { canvas } = init;
    canvas.style.imageRendering = opts.renderFilter === 'pixelated' ? 'pixelated' : 'auto';
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d)
        throw new Error('mgba: could not acquire a 2d canvas context');
    // ---------------------------------------------------------------- audio
    const audioCtx = new AudioContext();
    const notifyAudioState = () => init.onAudioStateChange?.(audioCtx.state);
    const workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
    await audioCtx.audioWorklet.addModule(workletUrl);
    URL.revokeObjectURL(workletUrl);
    const sink = new AudioWorkletNode(audioCtx, 'mgba-sink', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
    });
    const gain = audioCtx.createGain();
    gain.gain.value = Math.max(0, Math.min(1, opts.volume));
    sink.connect(gain).connect(audioCtx.destination);
    let enqueuedFrames = 0;
    let consumedFrames = 0;
    let audioGeneration = 0;
    sink.port.onmessage = (e) => {
        if (e.data.generation === audioGeneration)
            consumedFrames = e.data.consumed;
    };
    // --------------------------------------------------------------- module
    const jsUrl = init.jsUrl ?? new URL('./mgba.js', import.meta.url).href;
    const wasmUrl = init.wasmUrl ?? new URL('./mgba.wasm', jsUrl).href;
    const key = JSON.stringify([jsUrl, wasmUrl]);
    const preloaded = preloadedModules.get(key);
    preloadedModules.delete(key);
    const mod = await (preloaded?.catch(() => instantiateMgbaModule(jsUrl, wasmUrl)) ?? instantiateMgbaModule(jsUrl, wasmUrl));
    // ----------------------------------------------------------------- boot
    mod._mgbawasm_init();
    mod._mgbawasm_set_log_level(MGBA_LOG_LEVEL_IDS[opts.logLevel]);
    /** Copies a string into the heap as NUL-terminated UTF-8 (caller frees). */
    const heapString = (value) => {
        const size = mod.lengthBytesUTF8(value) + 1;
        const ptr = mod._malloc(size);
        mod.stringToUTF8(value, ptr, size);
        return ptr;
    };
    /**
     * Boots the cartridge. Everything the core reads while mapping it — the
     * platform, the Game Boy model, the BIOS, `skipBios` — is settled here,
     * which is why the options that feed it are tagged "needs reset".
     */
    const bootCore = () => {
        const romPtr = heapAlloc(mod, romBytes);
        const biosPtr = biosBytes ? heapAlloc(mod, biosBytes) : 0;
        const gbModel = MGBA_GB_MODEL_VALUES[opts.gbModel];
        const gbModelPtr = gbModel ? heapString(gbModel) : 0;
        const ok = mod._mgbawasm_load(romPtr, romBytes.length, biosPtr, biosBytes?.length ?? 0, MGBA_PLATFORM_IDS[opts.system], gbModelPtr, opts.skipBios ? 1 : 0);
        mod._free(romPtr);
        if (biosPtr)
            mod._free(biosPtr);
        if (gbModelPtr)
            mod._free(gbModelPtr);
        if (!ok) {
            throw new Error('mgba: ROM load failed — is this a valid .gba/.gb/.gbc cartridge image?');
        }
    };
    function releaseModule() {
        mod._mgbawasm_unload();
        if (!preloadedModules.has(key))
            preloadedModules.set(key, Promise.resolve(mod));
    }
    try {
        bootCore();
    }
    catch (error) {
        releaseModule();
        throw error;
    }
    const platform = mod._mgbawasm_platform();
    const system = platform === PLATFORM_GB ? 'gb' : 'gba';
    if (init.expectedSystem && system !== init.expectedSystem) {
        releaseModule();
        throw new Error('ROM 内容与文件扩展名不匹配');
    }
    // Without a BIOS image mGBA runs its high-level replacement, which has no
    // boot animation to play — so the option is not merely ignored, it is
    // meaningless, and the state is corrected rather than left lying.
    const hasBios = mod._mgbawasm_has_bios() === 1;
    if (!hasBios)
        opts.skipBios = true;
    /** Maps a fresh cartridge, then re-pushes everything that is not boot-time. */
    const rebootCore = () => {
        bootCore();
        applyLiveSettings();
        framerate = mod._mgbawasm_framerate_micro() / 1e6 || 60;
    };
    /** Re-pushes every option the core keeps in its own config. */
    const applyLiveSettings = () => {
        mod._mgbawasm_set_log_level(MGBA_LOG_LEVEL_IDS[opts.logLevel]);
        mod._mgbawasm_set_idle_optimization?.(IDLE_IDS[opts.idleOptimization] ?? 1);
        mod._mgbawasm_set_allow_opposing_directions?.(opts.allowOpposingDirections ? 1 : 0);
    };
    applyLiveSettings();
    let framerate = mod._mgbawasm_framerate_micro() / 1e6 || 60;
    /**
     * The rate the core is emitting at *now*, pushed to the worklet whenever it
     * moves. A GBA game raising the SOUNDBIAS resolution doubles it mid-play, so
     * this is re-read every tick rather than latched at boot.
     */
    let coreRate = 0;
    let playbackSpeed = 1;
    let audioPlaybackSpeed = 1;
    const syncCoreRate = () => {
        const rate = mod._mgbawasm_sample_rate();
        if (rate > 0 && rate !== coreRate) {
            coreRate = rate;
            sink.port.postMessage({ rate: rate * audioPlaybackSpeed });
        }
        return coreRate;
    };
    syncCoreRate();
    // Scratch space the core drains audio into, sized for a comfortable multiple
    // of a frame's worth of stereo samples.
    const AUDIO_SCRATCH_FRAMES = 4096;
    const audioPtr = mod._malloc(AUDIO_SCRATCH_FRAMES * 2 * 2);
    let keepAudioSpeed = false;
    let bgmSink;
    let bgmEnqueued = 0;
    let bgmConsumed = 0;
    let bgmOutputGeneration = 0;
    let bgmCoreGeneration = -1;
    const bgmQueueTarget = Math.round(audioCtx.sampleRate * 0.06);
    const resetBgmQueue = () => {
        bgmEnqueued = bgmConsumed = 0;
        bgmSink?.port.postMessage({ reset: ++bgmOutputGeneration });
    };
    const configureBgm = () => {
        mod._mgbawasm_bgm_enable?.(keepAudioSpeed && playbackSpeed !== 1 ? 1 : 0);
    };
    const changeBgmRoute = (generation) => {
        if (bgmCoreGeneration === generation)
            return;
        if ((bgmCoreGeneration < 0) !== (generation < 0)) {
            // The main stream changes from full audio to effects, or back again.
            // Drop queued samples from the old route rather than mixing both musics.
            enqueuedFrames = consumedFrames = 0;
            sink.port.postMessage({ reset: ++audioGeneration });
        }
        bgmCoreGeneration = generation;
        resetBgmQueue();
    };
    const pumpBgm = (audioActive) => {
        if (!keepAudioSpeed || playbackSpeed === 1 || !audioActive)
            return;
        const render = mod._mgbawasm_bgm_render;
        if (!render)
            return;
        // Poll even when the queue is full so songs or invalidated drivers can
        // discard stale audio immediately, without restarting the game.
        const generation = render(audioPtr, 0, audioCtx.sampleRate);
        changeBgmRoute(generation);
        if (generation < 0)
            return; // No isolated driver: native audio continues.
        if (!bgmSink) {
            bgmSink = new AudioWorkletNode(audioCtx, 'mgba-sink', {
                numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
            });
            bgmSink.connect(gain);
            bgmSink.port.onmessage = (e) => {
                if (e.data.generation === bgmOutputGeneration)
                    bgmConsumed = e.data.consumed;
            };
            bgmSink.port.postMessage({ rate: audioCtx.sampleRate });
            bgmSink.port.postMessage({ reset: bgmOutputGeneration });
        }
        const needed = Math.min(AUDIO_SCRATCH_FRAMES, bgmQueueTarget - (bgmEnqueued - bgmConsumed));
        if (needed <= 0)
            return;
        const renderedGeneration = render(audioPtr, needed, audioCtx.sampleRate);
        changeBgmRoute(renderedGeneration);
        if (renderedGeneration < 0)
            return;
        const start = audioPtr >> 1;
        const pcm = mod.HEAP16.slice(start, start + needed * 2);
        bgmSink.port.postMessage(pcm, [pcm.buffer]);
        bgmEnqueued += needed;
    };
    // ---------------------------------------------------------- persistence
    const persistEnabled = init.persist && typeof navigator !== 'undefined';
    /**
     * mGBA hands out savedata by cloning it into a fresh buffer rather than
     * exposing a live pointer, so a snapshot is taken and copied out before
     * anything else can touch the heap.
     */
    const cloneSram = (withRtc = true) => {
        const size = mod._mgbawasm_sram_save(withRtc ? 1 : 0);
        if (!size)
            return null;
        const ptr = mod._mgbawasm_sram_ptr();
        if (!ptr)
            return null;
        // Copied out of the heap rather than sliced from it, so the bytes are not
        // sitting on the WASM memory that a growth could detach.
        const bytes = new Uint8Array(size);
        bytes.set(mod.HEAPU8.subarray(ptr, ptr + size));
        return bytes;
    };
    let lastSram = null;
    let lastRtc = null;
    let batteryImported = false;
    let persistenceBlocked = false;
    const batteryName = `${init.gameName || 'game'}.sav`;
    const rtcName = `${init.gameName || 'game'}.rtc`;
    const exportRtc = () => {
        const ptr = mod._mgbawasm_rtc_export();
        return ptr ? mod.HEAPU8.slice(ptr, ptr + 16) : null;
    };
    const importRtc = (bytes) => {
        if (bytes.length !== 16)
            return false;
        const ptr = heapAlloc(mod, bytes);
        try {
            return !!mod._mgbawasm_rtc_import(ptr, bytes.length);
        }
        finally {
            mod._free(ptr);
        }
    };
    const importBattery = (bytes) => {
        if (!bytes.length || bytes.length > 0x80010)
            return false;
        const ptr = heapAlloc(mod, bytes);
        try {
            return !!mod._mgbawasm_sram_load(ptr, bytes.length);
        }
        finally {
            mod._free(ptr);
        }
    };
    const readFile = async (dir, name) => {
        try {
            const file = await (await dir.getFileHandle(name)).getFile();
            if (!file.size || file.size > 0x80010)
                throw new Error(`无效的电池存档：${name}`);
            return new Uint8Array(await file.arrayBuffer());
        }
        catch (error) {
            if (error instanceof DOMException && error.name === 'NotFoundError')
                return null;
            throw error;
        }
    };
    const restoreSram = async () => {
        if (!persistEnabled)
            return;
        try {
            const dir = await opfsDir(init.storagePath, false);
            if (!dir)
                return;
            const bytes = await readFile(dir, batteryName);
            const rtc = await readFile(dir, rtcName);
            if (rtc && rtc.length !== 16)
                throw new Error('本地 RTC 存档长度错误');
            if (bytes && rtc) {
                const combined = new Uint8Array(bytes.length + rtc.length);
                combined.set(bytes);
                combined.set(rtc, bytes.length);
                if (!importBattery(combined))
                    throw new Error('本地电池或 RTC 存档无法载入，已保留原文件');
            }
            else {
                if (bytes && !importBattery(bytes))
                    throw new Error('本地电池存档无法载入，已保留原文件');
                if (rtc && !importRtc(rtc))
                    throw new Error('本地 RTC 存档无法载入，已保留原文件');
            }
            if (bytes)
                lastSram = bytes;
            if (rtc)
                lastRtc = rtc;
        }
        catch (error) {
            persistenceBlocked = true;
            init.onPersistenceError?.(error);
        }
    };
    let persistQueue = Promise.resolve();
    /** Capture synchronously; serialize writes so older snapshots cannot win. */
    const persistSram = () => {
        if (!persistEnabled)
            return Promise.resolve(false);
        if (persistenceBlocked)
            return Promise.reject(new Error('本地存档恢复失败，自动覆盖已停止；请先导入有效存档'));
        const bytes = cloneSram(false);
        const rtc = exportRtc();
        const intentional = batteryImported || !!mod._mgbawasm_sram_written();
        if ((!bytes || !intentional) && !rtc)
            return Promise.resolve(false);
        const write = persistQueue.then(async () => {
            const same = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);
            const batteryChanged = bytes && intentional && !same(lastSram, bytes);
            const rtcChanged = rtc && !same(lastRtc, rtc);
            if (!batteryChanged && !rtcChanged)
                return false;
            const dir = await opfsDir(init.storagePath, true);
            if (!dir)
                throw new Error('浏览器本地存储不可用，请导出存档备份');
            const put = async (name, data) => {
                const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
                try {
                    await writable.write(data);
                    await writable.close();
                }
                catch (error) {
                    await writable.abort().catch(() => { });
                    throw error;
                }
            };
            if (batteryChanged && bytes) {
                await put(batteryName, bytes);
                lastSram = bytes;
            }
            if (rtcChanged && rtc) {
                await put(rtcName, rtc);
                lastRtc = rtc;
            }
            return true;
        });
        persistQueue = write.catch(() => { });
        return write;
    };
    await restoreSram();
    // ---------------------------------------------------------------- input
    let keyMask = 0;
    let padMask = 0;
    let sentMask = -1;
    let codeToBit = new Map();
    const pushInput = () => {
        const mask = keyMask | padMask;
        if (mask !== sentMask) {
            sentMask = mask;
            mod._mgbawasm_set_keys(mask);
        }
    };
    const buildKeymap = (map) => {
        codeToBit = new Map();
        for (const [action, code] of Object.entries(map)) {
            const dot = action.indexOf('.');
            if (!code)
                continue;
            // The handheld has one controller, so a "p1." prefix is accepted but
            // never required.
            const control = dot < 0 ? action : action.slice(dot + 1);
            const bit = KEY_BITS[control];
            if (bit !== undefined)
                codeToBit.set(code, bit);
        }
    };
    buildKeymap(DEFAULT_KEYMAP);
    // Gamepad button per control (standard mapping); the left stick always moves too.
    let padTable = { ...DEFAULT_PADMAP };
    const setControls = (controls) => {
        const keys = { ...DEFAULT_KEYMAP };
        for (const [control, code] of Object.entries(controls.keys ?? {})) {
            if (typeof code === 'string' && code)
                keys[`p1.${control}`] = code;
        }
        buildKeymap(keys);
        padTable = { ...DEFAULT_PADMAP };
        for (const [control, button] of Object.entries(controls.buttons ?? {})) {
            if (Number.isInteger(button) && control in padTable)
                padTable[control] = button;
        }
        keyMask = 0;
        pushInput();
    };
    const applyKey = (code, down) => {
        const bit = codeToBit.get(code);
        if (bit === undefined)
            return false;
        const flag = 1 << bit;
        keyMask = down ? keyMask | flag : keyMask & ~flag;
        pushInput();
        return true;
    };
    const onKeyDown = (e) => {
        if (e.repeat)
            return;
        if (applyKey(e.code, true))
            e.preventDefault();
    };
    const onKeyUp = (e) => {
        if (applyKey(e.code, false))
            e.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    /** Gamepad polling (standard mapping). */
    const pollGamepads = () => {
        if (!opts.gamepads || !navigator.getGamepads)
            return;
        let mask = 0;
        // Every connected pad plays: a physical one and the on-screen touch pad alike.
        for (const pad of navigator.getGamepads()) {
            if (!pad || !pad.connected)
                continue;
            const btn = (control) => !!pad.buttons[padTable[control]]?.pressed;
            const ax = (i) => pad.axes[i] ?? 0;
            if (btn('a'))
                mask |= 1 << KEY_BITS.a;
            if (btn('b'))
                mask |= 1 << KEY_BITS.b;
            if (btn('l'))
                mask |= 1 << KEY_BITS.l;
            if (btn('r'))
                mask |= 1 << KEY_BITS.r;
            if (btn('select'))
                mask |= 1 << KEY_BITS.select;
            if (btn('start'))
                mask |= 1 << KEY_BITS.start;
            if (btn('up') || ax(1) < -0.4)
                mask |= 1 << KEY_BITS.up;
            if (btn('down') || ax(1) > 0.4)
                mask |= 1 << KEY_BITS.down;
            if (btn('left') || ax(0) < -0.4)
                mask |= 1 << KEY_BITS.left;
            if (btn('right') || ax(0) > 0.4)
                mask |= 1 << KEY_BITS.right;
        }
        if (mask !== padMask) {
            padMask = mask;
            pushInput();
        }
    };
    // A ROM switch can close the context while a pause/resume is still queued.
    const settleAudio = (transition) => {
        void transition.catch(error => {
            if (running && audioCtx.state !== 'closed')
                console.warn('mgba: audio transition failed', error);
        });
    };
    // Browsers may refuse to start audio without a user gesture; retry on the
    // next interaction if the context comes up suspended during gameplay.
    const resumeAudio = () => {
        // A deliberate pause must keep buffered audio silent until resume().
        if (!running || paused)
            return;
        if (audioCtx.state === 'suspended')
            settleAudio(audioCtx.resume());
    };
    window.addEventListener('pointerdown', resumeAudio);
    window.addEventListener('keydown', resumeAudio);
    // --------------------------------------------------------------- render
    // Geometry is read from the core every frame: it is 240x160 on GBA, 160x144
    // on Game Boy, and 256x224 the moment a Super Game Boy border appears.
    let lastW = 0;
    let lastH = 0;
    // Previous frame, kept only while interframe blending is on.
    /**
     * Publishes the presentation ratio two ways.
     *
     * `aspect-ratio` shapes the element. `--mgba-aspect` is the same number in a
     * form arithmetic can use, so a stylesheet can size the canvas to fit its
     * container without knowing which core is running:
     *
     *     width: min(100%, calc(100% * var(--mgba-aspect)));
     *
     * Which is not a detail a host can hardcode here: it is 1.5 on GBA, 1.11 on
     * Game Boy, 1.14 once a Super Game Boy border appears, and 1.33 when the
     * player picks `aspect: '4:3'`.
     */
    const applyAspect = () => {
        if (!lastW)
            return;
        const fourThirds = opts.aspect === '4:3';
        canvas.style.aspectRatio = fourThirds ? '4 / 3' : `${lastW} / ${lastH}`;
        canvas.style.setProperty('--mgba-aspect', String(fourThirds ? 4 / 3 : lastW / lastH));
    };
    let startupCleanRaf = 0;
    let hasPresented = false;
    let displayImage = null;
    let displaySerial = -1;
    let zeroCopyDisplay = true;
    let fallbackCssW = 0, fallbackCssH = 0;
    const cancelStartupClean = () => {
        if (startupCleanRaf)
            cancelAnimationFrame(startupCleanRaf);
        startupCleanRaf = 0;
    };
    const cleanAfterStartup = () => {
        startupCleanRaf = 0;
        if (mod._mgbawasm_display_remaining() > 0) {
            startupCleanRaf = requestAnimationFrame(cleanAfterStartup);
        }
        else {
            renderFrame();
        }
    };
    const renderFrame = (live = false) => {
        const visible = document.visibilityState !== "hidden";
        // Auto-restore and its PNG preview do not start the presentation clock.
        if (!hasPresented && (!live || !visible))
            return;
        const w = mod._mgbawasm_video_width();
        const h = mod._mgbawasm_video_height();
        if (w <= 0 || h <= 0)
            return;
        if (w !== lastW || h !== lastH) {
            lastW = w;
            lastH = h;
            if (init.onVideoFrame) {
                canvas.width = w;
                canvas.height = h;
            }
            applyAspect();
            init.onResize?.();
        }
        const display = init.getDisplaySize?.();
        if (init.getDisplaySize && !display)
            return;
        const rect = display ? null : canvas.getBoundingClientRect();
        const dpr = display?.dpr ?? (window.devicePixelRatio || 1);
        if (rect) {
            // A bare canvas can use backing-store attributes as CSS dimensions.
            // Preserve its logical size instead of multiplying by DPR on every frame.
            if (!fallbackCssW || Math.abs(rect.width - canvas.width) > 1)
                fallbackCssW = rect.width || w * 2;
            if (!fallbackCssH || Math.abs(rect.height - canvas.height) > 1)
                fallbackCssH = rect.height || h * 2;
        }
        const aspect = opts.aspect === '4:3' ? 4 / 3 : w / h;
        const cssW = Math.min(fallbackCssW, fallbackCssH * aspect);
        const width = Math.max(1, display?.width ?? Math.round(cssW * dpr));
        const height = Math.max(1, display?.height ?? Math.round(cssW * dpr / aspect));
        const cap = Math.min(1, 4096 / width, 4096 / height, Math.sqrt(8388608 / (width * height)));
        const dw = Math.max(1, Math.floor(width * cap)), dh = Math.max(1, Math.floor(height * cap));
        const ptr = mod._mgbawasm_display_frame(dw, dh, dpr * cap, window.innerWidth, document.documentElement.classList.contains("compact-layout") ? 1 : 0, opts.interframeBlending ? 1 : 0);
        if (!ptr)
            return;
        const serial = mod._mgbawasm_display_serial();
        if (!displayImage || !displayImage.data.byteLength || serial !== displaySerial) {
            const heap = mod.HEAPU8.buffer, length = dw * dh * 4;
            if (!(heap instanceof ArrayBuffer))
                zeroCopyDisplay = false;
            if (zeroCopyDisplay && heap instanceof ArrayBuffer && (!displayImage || displayImage.data.buffer !== heap ||
                displayImage.data.byteOffset !== ptr || displayImage.width !== dw || displayImage.height !== dh)) {
                try {
                    displayImage = new ImageData(new Uint8ClampedArray(heap, ptr, length), dw, dh);
                }
                catch {
                    zeroCopyDisplay = false;
                    displayImage = null;
                }
            }
            if (!zeroCopyDisplay) {
                if (!displayImage || displayImage.width !== dw || displayImage.height !== dh) {
                    displayImage = ctx2d.createImageData(dw, dh);
                }
                displayImage.data.set(mod.HEAPU8.subarray(ptr, ptr + length));
            }
            displaySerial = serial;
            hasPresented = true;
            if (displayImage) {
                if (init.onVideoFrame)
                    init.onVideoFrame(displayImage, true, live && visible);
                else {
                    if (canvas.width !== dw || canvas.height !== dh) {
                        canvas.width = dw;
                        canvas.height = dh;
                    }
                    ctx2d.putImageData(displayImage, 0, 0);
                }
            }
        }
        if (mod._mgbawasm_display_remaining() > 0) {
            if (!startupCleanRaf)
                startupCleanRaf = requestAnimationFrame(cleanAfterStartup);
        }
        else
            cancelStartupClean();
    };
    let refitRaf = 0;
    const refitDisplay = () => {
        if (refitRaf || !hasPresented)
            return;
        refitRaf = requestAnimationFrame(() => { refitRaf = 0; renderFrame(); });
    };
    const displayObserver = new ResizeObserver(refitDisplay);
    displayObserver.observe(canvas);
    window.addEventListener('resize', refitDisplay);
    document.addEventListener('fullscreenchange', refitDisplay);
    // ------------------------------------------------------------ main loop
    // Audio-clocked pacing: keep ~90ms of audio queued ahead of the worklet's
    // consumption. While the AudioContext is suspended (no consumption), fall
    // back to wall-clock pacing so video still runs.
    //
    // Everything here counts in source frames, not output frames — the core's
    // rate is the one that fixes how much work a frame is, and the worklet
    // reports its consumption in the same unit for exactly that reason.
    const TARGET_SECONDS = 0.09;
    const MAX_FRAMES_PER_TICK = 5;
    const AUDIO_LOW_SECONDS = 0.045;
    const AUDIO_HIGH_SECONDS = 0.14;
    const MAX_DISPLAY_PACED_SPEED = 6;
    const AUDIO_REPORT_TIMEOUT_MS = 250;
    const MAX_TURBO_WORK_MS = 12;
    const MAX_4X_WORK_MS = 17;
    let rafId = 0;
    let running = false;
    let paused = false;
    let wallClockFrames = 0;
    let wallClockStart = 0;
    let normalTickTime;
    let normalFrameDebt = 0;
    let normalAudioActive = false;
    let lastAudioConsumption = 0;
    let lastAudioReportAt = 0;
    let turboAudioAt;
    let turboAudioFrames = 0;
    let persistTimer = null;
    const resetPresentation = () => {
        resetBgmQueue();
        bgmCoreGeneration = -1;
        enqueuedFrames = consumedFrames = 0;
        wallClockStart = wallClockFrames = 0;
        normalTickTime = undefined;
        normalFrameDebt = 0;
        normalAudioActive = false;
        turboAudioAt = undefined;
        turboAudioFrames = 0;
        sink.port.postMessage({ reset: ++audioGeneration });
        syncCoreRate();
        releaseKeys();
        renderFrame();
    };
    // Audio-clocked pacing only works while the audio clock actually advances.
    // A context can report `running` and still never render a quantum when there
    // is no output device (headless browsers, VMs without a sound card), and
    // then the buffer deficit never reappears and the picture freezes for good.
    // Watch AudioContext.currentTime and treat a clock that has not moved for
    // half a second as stalled, so pacing falls back to the wall clock.
    const AUDIO_STALL_MS = 500;
    let audioClockTime = -1;
    let audioClockWall = 0;
    let audioStalled = false;
    const audioClockAdvancing = (now) => {
        const t = audioCtx.currentTime;
        if (t !== audioClockTime) {
            audioClockTime = t;
            audioClockWall = now;
            audioStalled = false;
        }
        else if (now - audioClockWall > AUDIO_STALL_MS) {
            audioStalled = true;
        }
        return !audioStalled;
    };
    const drainAudio = (enqueue) => {
        // Short reads are the norm: the sample count a frame produces wobbles
        // around the nominal rate, so this drains whatever is actually there.
        for (;;) {
            const frames = mod._mgbawasm_read_audio(audioPtr, AUDIO_SCRATCH_FRAMES);
            if (frames <= 0)
                return;
            if (enqueue) {
                const start = audioPtr >> 1;
                const chunk = mod.HEAP16.slice(start, start + frames * 2);
                sink.port.postMessage(chunk, [chunk.buffer]);
                enqueuedFrames += frames;
            }
            if (frames < AUDIO_SCRATCH_FRAMES)
                return;
        }
    };
    const runFrames = (count, enqueueAudio, budgetMs = 0, paint = true) => {
        const deadline = budgetMs > 0 ? performance.now() + budgetMs : 0;
        // At 4x, drain at most four core frames together, well below the
        // 0x4000-sample core queue even at the higher GBA audio rate.
        const audioBatch = playbackSpeed >= 4 ? 4 : 1;
        const skipIntermediate = playbackSpeed > 4 && system === 'gba' && !opts.interframeBlending
            ? mod._mgbawasm_run_frame_unpainted : undefined;
        let completed = 0;
        while (completed < count) {
            // Paint the first frame so the tick always has a new image even if its
            // time budget runs out before all the remaining emulated frames finish.
            if (skipIntermediate && (!paint || completed > 0))
                skipIntermediate();
            else
                mod._mgbawasm_run_frame();
            completed++;
            if (completed % audioBatch === 0)
                drainAudio(enqueueAudio);
            if (deadline && performance.now() >= deadline)
                break;
        }
        if (completed % audioBatch !== 0)
            drainAudio(enqueueAudio);
        return completed;
    };
    // At normal and moderate speeds, schedule by display time instead of
    // bursty worklet reports. The audio queue corrects drift, not display phase.
    // Only correct large buffer drift; leave room for audio report latency.
    const displayPacedFrames = (now, rate, audioActive) => {
        const framesPerSecond = framerate * playbackSpeed;
        const frameLimit = Math.ceil(MAX_FRAMES_PER_TICK * playbackSpeed);
        if (normalTickTime === undefined) {
            normalFrameDebt = playbackSpeed;
        }
        else {
            const elapsed = Math.max(0, now - normalTickTime);
            normalFrameDebt = Math.min(frameLimit, normalFrameDebt + elapsed * framesPerSecond / 1000);
        }
        normalTickTime = now;
        const scheduled = Math.floor(normalFrameDebt + 0.5);
        normalFrameDebt -= scheduled;
        if (!audioActive) {
            normalAudioActive = false;
            return scheduled;
        }
        if (!normalAudioActive) {
            // Drop stale samples when audio recovers or autoplay is unlocked.
            enqueuedFrames = consumedFrames = 0;
            sink.port.postMessage({ reset: ++audioGeneration });
            normalAudioActive = true;
            lastAudioConsumption = 0;
            lastAudioReportAt = now;
            return Math.max(scheduled, Math.round(framesPerSecond * TARGET_SECONDS));
        }
        if (playbackSpeed > 1) {
            if (lastAudioConsumption !== consumedFrames) {
                lastAudioConsumption = consumedFrames;
                lastAudioReportAt = now;
            }
            else if (now - lastAudioReportAt > AUDIO_REPORT_TIMEOUT_MS) {
                // The context clock may advance even when worklet feedback has stopped.
                // Rebase the queue without waiting for feedback to make video progress.
                enqueuedFrames = consumedFrames = lastAudioConsumption = 0;
                lastAudioReportAt = now;
                sink.port.postMessage({ reset: ++audioGeneration });
                return scheduled;
            }
        }
        // At high speed, the resampler follows core throughput. Feeding queue
        // pressure back into scheduling would make a brief audio slowdown stick.
        if (playbackSpeed > 4)
            return scheduled;
        const bufferedSeconds = (enqueuedFrames - consumedFrames) / (rate * audioPlaybackSpeed);
        if (bufferedSeconds < AUDIO_LOW_SECONDS)
            return scheduled + 1;
        if (bufferedSeconds > AUDIO_HIGH_SECONDS) {
            return playbackSpeed === 1 ? Math.max(0, scheduled - 1) : (scheduled > 1 ? scheduled - 1 : scheduled);
        }
        return scheduled;
    };
    // At 6x and unlimited, feed audio at the speed the core actually sustains. Requesting
    // the nominal sample rate on a slower device repeatedly empties the queue.
    const updateTurboAudioRate = (now, completed, rate) => {
        if (playbackSpeed <= 4 || rate <= 0)
            return;
        if (turboAudioAt === undefined) {
            turboAudioAt = now;
            turboAudioFrames = completed;
            return;
        }
        turboAudioFrames += completed;
        const elapsed = now - turboAudioAt;
        if (elapsed < 250)
            return;
        const actual = (turboAudioFrames - completed) * 1000 / (elapsed * framerate);
        turboAudioAt = now;
        turboAudioFrames = completed;
        const queued = (enqueuedFrames - consumedFrames) / (rate * audioPlaybackSpeed);
        const correction = queued < 0.045 ? -0.22 : queued > 0.13 ? 0.32 : 0;
        const minimum = playbackSpeed === Infinity ? 0.25 : playbackSpeed / 4;
        const target = Math.max(minimum, Math.min(playbackSpeed, actual >= playbackSpeed - 0.12 && correction >= 0 ? playbackSpeed : actual + correction));
        const weight = target < audioPlaybackSpeed ? 0.7 : 0.45;
        const next = audioPlaybackSpeed + (target - audioPlaybackSpeed) * weight;
        if (Math.abs(next - audioPlaybackSpeed) >= 0.035) {
            audioPlaybackSpeed = next;
            sink.port.postMessage({ rate: rate * audioPlaybackSpeed });
        }
    };
    // A separate task queue gives unlimited mode CPU time between display
    // refreshes. Each slice has a short time budget so input and painting can run.
    const unlimitedChannel = new MessageChannel();
    let unlimitedTaskPending = false;
    let unlimitedFramePending = false;
    const queueUnlimited = () => {
        if (unlimitedTaskPending || !running || paused || document.hidden || playbackSpeed !== Infinity)
            return;
        unlimitedTaskPending = true;
        unlimitedChannel.port2.postMessage(null);
    };
    unlimitedChannel.port1.onmessage = () => {
        unlimitedTaskPending = false;
        if (!running || paused || playbackSpeed !== Infinity)
            return;
        if (document.hidden) {
            turboAudioAt = undefined;
            normalAudioActive = false;
            return;
        }
        const now = performance.now();
        pollGamepads();
        const rate = syncCoreRate();
        const audioActive = audioCtx.state === 'running' && audioClockAdvancing(now);
        if (!audioActive) {
            normalAudioActive = false;
            turboAudioAt = undefined;
        }
        else if (!normalAudioActive || (lastAudioConsumption === consumedFrames && now - lastAudioReportAt > AUDIO_REPORT_TIMEOUT_MS)) {
            normalAudioActive = true;
            enqueuedFrames = consumedFrames = lastAudioConsumption = 0;
            lastAudioReportAt = now;
            sink.port.postMessage({ reset: ++audioGeneration });
        }
        else if (lastAudioConsumption !== consumedFrames) {
            lastAudioConsumption = consumedFrames;
            lastAudioReportAt = now;
        }
        const completed = runFrames(Infinity, audioActive, 5, !unlimitedFramePending);
        unlimitedFramePending = true;
        init.onFrames?.(completed, framerate);
        if (audioActive)
            updateTurboAudioRate(now, completed, rate);
        queueUnlimited();
    };
    const tick = (now) => {
        if (!running || paused)
            return;
        rafId = requestAnimationFrame(tick);
        if (playbackSpeed === Infinity) {
            if (unlimitedFramePending)
                renderFrame(true);
            unlimitedFramePending = false;
            pumpBgm(audioCtx.state === 'running' && audioClockAdvancing(now));
            queueUnlimited();
            return;
        }
        pollGamepads();
        const rate = syncCoreRate();
        const audioActive = audioCtx.state === 'running' && audioClockAdvancing(now);
        const displayPaced = playbackSpeed >= 1 && playbackSpeed <= MAX_DISPLAY_PACED_SPEED;
        let frames = 0;
        if (displayPaced) {
            frames = displayPacedFrames(now, rate, audioActive);
        }
        else if (audioActive) {
            const buffered = enqueuedFrames - consumedFrames;
            const deficit = Math.round(rate * playbackSpeed * TARGET_SECONDS) - buffered;
            const perEmulatedFrame = rate / framerate;
            if (deficit > 0)
                frames = Math.ceil(deficit / perEmulatedFrame);
            wallClockStart = 0;
        }
        else {
            // Wall-clock fallback (audio blocked or stalled): accumulate at the core
            // framerate, scaled by the selected playback speed.
            if (!wallClockStart) {
                wallClockStart = now;
                wallClockFrames = 0;
            }
            const due = Math.floor(((now - wallClockStart) / 1000) * framerate * playbackSpeed);
            frames = due - wallClockFrames;
            wallClockFrames = due;
        }
        const batchLimit = playbackSpeed > 4 ? Math.ceil(playbackSpeed) + 2
            : playbackSpeed === 4 ? 5 : Math.ceil(MAX_FRAMES_PER_TICK * playbackSpeed);
        frames = Math.max(0, Math.min(batchLimit, frames));
        let completed = 0;
        if (frames > 0) {
            // Boost can catch up on the next refresh, but a long batch here delays
            // both input and the next paint, making the following batch even larger.
            const budget = playbackSpeed >= 4 ? MAX_4X_WORK_MS : (displayPaced && playbackSpeed > 1 ? MAX_TURBO_WORK_MS : 0);
            completed = runFrames(frames, !displayPaced || audioActive, budget);
            if (budget)
                normalFrameDebt = Math.min(normalFrameDebt + frames - completed, playbackSpeed);
            renderFrame(completed > 0);
            init.onFrames?.(completed, framerate);
        }
        if (audioActive)
            updateTurboAudioRate(now, completed, rate);
        else
            turboAudioAt = undefined;
        pumpBgm(audioActive);
    };
    const startLoop = () => {
        if (rafId)
            cancelAnimationFrame(rafId);
        wallClockStart = 0;
        normalTickTime = undefined;
        normalFrameDebt = 0;
        turboAudioAt = undefined;
        turboAudioFrames = 0;
        unlimitedFramePending = false;
        rafId = requestAnimationFrame(tick);
    };
    // -------------------------------------------------------- live settings
    // What the cartridge was actually mapped with. A change to any of these only
    // lands on the next boot, which is what reset() below does.
    let bootedSystem = opts.system;
    let bootedGbModel = opts.gbModel;
    let bootedSkipBios = opts.skipBios;
    /**
     * How each setting reaches the running emulator. A key left out here — or
     * dropped because the loaded wasm predates its shim setter — is reported as
     * unsupported and does not appear in the menu.
     */
    const appliers = {
        renderFilter: (value) => {
            canvas.style.imageRendering = value === 'pixelated' ? 'pixelated' : 'auto';
        },
        aspect: () => {
            applyAspect();
            init.onResize?.();
        },
        interframeBlending: refitDisplay,
        volume: (value) => {
            gain.gain.value = Math.max(0, Math.min(1, Number(value)));
        },
        gamepads: (value) => {
            // Whatever a pad was holding when polling stopped would otherwise stay
            // pressed forever.
            if (!value) {
                padMask = 0;
                pushInput();
            }
        },
        logLevel: (value) => mod._mgbawasm_set_log_level(MGBA_LOG_LEVEL_IDS[value]),
    };
    const setIdle = mod._mgbawasm_set_idle_optimization;
    if (setIdle) {
        appliers.idleOptimization = (value) => setIdle.call(mod, IDLE_IDS[String(value)] ?? 1);
    }
    const setOpposing = mod._mgbawasm_set_allow_opposing_directions;
    if (setOpposing) {
        appliers.allowOpposingDirections = (value) => setOpposing.call(mod, value ? 1 : 0);
    }
    let cheatPacket = '';
    function applyCheatPacket(packet) {
        const ptr = heapString(packet);
        try {
            return mod._mgbawasm_cheats_replace(ptr);
        }
        finally {
            mod._free(ptr);
        }
    }
    // Recorded now, applied by reset().
    appliers.system = () => { };
    appliers.gbModel = () => { };
    // Without a real BIOS there is no intro to skip, so the option is dropped
    // from the menu entirely rather than offered as a lie.
    if (hasBios)
        appliers.skipBios = () => { };
    const engineConfig = bindConfig(state, appliers);
    // Settings written live are remembered for this namespace (localStorage), so a
    // host's own settings screen needs no persistence of its own.
    const engineWrite = engineConfig.write;
    engineConfig.write = (key, value) => {
        const ok = engineWrite(key, value);
        if (ok)
            settingsStore.save(engineConfig.values());
        return ok;
    };
    /** Lets go of every key and pad button, so nothing stays held across a pause. */
    const releaseKeys = () => {
        keyMask = 0;
        padMask = 0;
        pushInput();
    };
    return {
        config: engineConfig,
        system,
        aspect() {
            if (opts.aspect === '4:3')
                return 4 / 3;
            return lastW && lastH ? lastW / lastH : system === 'gb' ? 10 / 9 : 3 / 2;
        },
        resumeAudio,
        start() {
            if (running)
                return;
            running = true;
            paused = false;
            resumeAudio();
            if (init.onAudioStateChange) {
                audioCtx.addEventListener('statechange', notifyAudioState);
                notifyAudioState();
            }
            startLoop();
            if (persistEnabled) {
                persistTimer = setInterval(() => { void persistSram().catch((error) => init.onPersistenceError?.(error)); }, 15000);
            }
        },
        pause() {
            if (!running || paused)
                return;
            paused = true;
            cancelAnimationFrame(rafId);
            rafId = 0;
            releaseKeys();
            settleAudio(audioCtx.suspend());
        },
        resume() {
            if (!running || !paused)
                return;
            paused = false;
            releaseKeys();
            if (playbackSpeed !== 1) {
                enqueuedFrames = consumedFrames = 0;
                normalAudioActive = false;
                sink.port.postMessage({ reset: ++audioGeneration });
            }
            settleAudio(audioCtx.resume());
            startLoop();
        },
        setSpeed(multiplier) {
            if (multiplier !== Infinity && (!Number.isFinite(multiplier) || multiplier < 0.2 || multiplier > 6)) {
                throw new RangeError('mgba: speed must be between 0.2x and 6x, or Infinity');
            }
            if (multiplier === playbackSpeed)
                return;
            playbackSpeed = multiplier;
            audioPlaybackSpeed = multiplier === Infinity ? Math.max(audioPlaybackSpeed, 4) : multiplier;
            unlimitedFramePending = false;
            coreRate = 0;
            configureBgm();
            resetPresentation();
        },
        setKeepAudioSpeed(enabled) {
            if (enabled === keepAudioSpeed)
                return;
            keepAudioSpeed = enabled;
            configureBgm();
            if (playbackSpeed !== 1)
                resetPresentation();
        },
        setCheats(entries) {
            if (entries.length > 128)
                return -1;
            for (const [index, entry] of entries.entries()) {
                const maxType = system === 'gba' ? 4 : 2;
                if (!Number.isInteger(entry.type) || entry.type < 0 || entry.type > maxType ||
                    !entry.lines.length || entry.lines.length > 256)
                    return index + 1;
                const gs = /^[0-9A-F]{8}$/;
                const genie = /^[0-9A-F]{3}-[0-9A-F]{3}(?:-[0-9A-F]{3})?$/;
                const gba = /^[0-9A-F]{8}(?::(?:[0-9A-F]{2}|[0-9A-F]{4}|[0-9A-F]{8})| (?:[0-9A-F]{4}|[0-9A-F]{8}))$/;
                if (entry.lines.some(line => !(system === 'gba' ? gba.test(line) :
                    (entry.type !== 2 && gs.test(line)) || (entry.type !== 1 && genie.test(line)))))
                    return index + 1;
            }
            const packet = entries.map(entry => String(entry.type) + (entry.enabled ? '1' : '0') + '\n' + entry.lines.join('\n')).join('\x1e');
            const result = applyCheatPacket(packet);
            if (!result)
                cheatPacket = packet;
            return result;
        },
        reset() {
            const needsReboot = opts.system !== bootedSystem ||
                opts.gbModel !== bootedGbModel ||
                opts.skipBios !== bootedSkipBios;
            if (!needsReboot) {
                mod._mgbawasm_reset();
                resetPresentation();
                return;
            }
            // A reboot throws the cartridge away and maps a new one, so battery RAM
            // is carried across by hand — on hardware it would have survived the
            // power cycle.
            const sram = cloneSram();
            rebootCore();
            if (cheatPacket)
                applyCheatPacket(cheatPacket);
            bootedSystem = opts.system;
            bootedGbModel = opts.gbModel;
            bootedSkipBios = opts.skipBios;
            if (sram) {
                const ptr = heapAlloc(mod, sram);
                mod._mgbawasm_sram_load(ptr, sram.length);
                mod._free(ptr);
            }
            resetPresentation();
        },
        saveState() {
            const size = mod._mgbawasm_state_capture();
            if (!size)
                throw new Error('mgba: failed to save state');
            const ptr = mod._mgbawasm_state_ptr();
            if (!ptr)
                throw new Error('mgba: failed to read state');
            return mod.HEAPU8.slice(ptr, ptr + size);
        },
        loadState(data) {
            if (!data.length || data.length > 2 * 1024 * 1024)
                return false;
            const ptr = heapAlloc(mod, data);
            const ok = mod._mgbawasm_state_restore(ptr, data.length);
            mod._free(ptr);
            if (ok) {
                resetPresentation();
                if (system === 'gba') {
                    batteryImported = true;
                    persistenceBlocked = false;
                }
                // The caller restores the PNG preview; the next emulated frame redraws it.
            }
            return !!ok;
        },
        importSave(data, format) {
            if (system === 'gb') {
                if (format === 'state' && this.loadState(data))
                    return 0;
                if (format === 'sav' && this.importBattery(data)) {
                    this.reset();
                    return 0;
                }
                throw new Error('GB/GBC 存档格式不支持或与当前游戏不匹配');
            }
            const id = SAVE_FORMATS[format];
            if (id === undefined || !data.length || data.length > 8 * 1024 * 1024) {
                throw new Error('不支持或无效的存档格式');
            }
            if (typeof mod._mgbawasm_convert_save !== 'function') {
                throw new Error('当前核心缺少存档转换接口，请重新构建运行文件');
            }
            const convert = (target) => {
                const sourcePtr = heapAlloc(mod, data);
                let targetPtr = 0;
                try {
                    targetPtr = heapAlloc(mod, target);
                    const size = mod._mgbawasm_convert_save(id, sourcePtr, data.length, targetPtr, target.length);
                    if (!size) {
                        const reason = mod.UTF8ToString(mod._mgbawasm_save_conversion_error());
                        throw new Error('存档转换失败：' + reason);
                    }
                    const ptr = mod._mgbawasm_converted_save_ptr();
                    return { state: mod.HEAPU8.slice(ptr, ptr + size), warnings: mod._mgbawasm_save_conversion_warnings() };
                }
                finally {
                    mod._mgbawasm_clear_converted_save();
                    if (targetPtr)
                        mod._free(targetPtr);
                    mod._free(sourcePtr);
                }
            };
            const previous = this.saveState();
            // Check identity/chip compatibility before a battery import resets the game.
            let converted = convert(previous);
            const battery = id >= SAVE_FORMATS.sav;
            const previousImported = batteryImported;
            const previousBlocked = persistenceBlocked;
            const previousWritten = mod._mgbawasm_sram_written();
            try {
                if (battery) {
                    this.reset();
                    converted = convert(this.saveState());
                }
                if (!this.loadState(converted.state))
                    throw new Error('存档与当前游戏、BIOS 或核心状态不匹配');
                return converted.warnings;
            }
            catch (error) {
                if (battery) {
                    const restored = this.loadState(previous);
                    batteryImported = previousImported;
                    persistenceBlocked = previousBlocked;
                    mod._mgbawasm_set_sram_written(previousWritten);
                    if (!restored)
                        throw new Error('导入失败且无法恢复原状态，请重新载入游戏');
                }
                throw error;
            }
        },
        async snapshot() {
            const ptr = mod._mgbawasm_snapshot_png();
            const size = mod._mgbawasm_snapshot_png_size();
            return ptr && size ? new Blob([mod.HEAPU8.slice(ptr, ptr + size)], { type: "image/png" }) : null;
        },
        persistSram,
        exportBattery: (withRtc = false) => cloneSram(withRtc),
        importBattery(bytes) {
            const ok = importBattery(bytes);
            if (ok) {
                batteryImported = true;
                persistenceBlocked = false;
                resetPresentation();
            }
            return ok;
        },
        exportRtc,
        importRtc,
        setControls,
        async destroy() {
            displayObserver.disconnect();
            window.removeEventListener("resize", refitDisplay);
            document.removeEventListener("fullscreenchange", refitDisplay);
            if (refitRaf)
                cancelAnimationFrame(refitRaf);
            cancelStartupClean();
            running = false;
            unlimitedChannel.port1.close();
            unlimitedChannel.port2.close();
            paused = false;
            if (rafId)
                cancelAnimationFrame(rafId);
            rafId = 0;
            if (persistTimer)
                clearInterval(persistTimer);
            persistTimer = null;
            try {
                await persistSram();
                await persistQueue;
            }
            catch (error) {
                init.onPersistenceError?.(error);
            }
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('keyup', onKeyUp);
            audioCtx.removeEventListener('statechange', notifyAudioState);
            window.removeEventListener('pointerdown', resumeAudio);
            window.removeEventListener('keydown', resumeAudio);
            bgmSink?.port.close();
            bgmSink?.disconnect();
            sink.disconnect();
            gain.disconnect();
            await audioCtx.close().catch(() => { });
            mod._free(audioPtr);
            // Keep the presentation clock on the same WASM instance across ROMs.
            releaseModule();
        },
    };
}
//# sourceMappingURL=mgba.core.js.map