import { createMgbaCore, createMgbaIdleSvg, extractRom } from "../mgba/mgba.core.js";
import { isExtraArchive, openArchiveRom } from "./archive-rom.js";
import { createSaveSlots } from "./save-slots.js";
import { createCheatDialog } from "./cheats.js";
import { exportSaveArchive } from "./save-files.js";
import { createPixelPresenter } from "./pixel-presenter.js";
import { createTouchLayout } from "./touch-layout.js";
import { saveImportAccept, importSaveFile } from "./save-import.js";

const $ = (id) => document.getElementById(id);
// Suppress long-press menus on the game, controls and save previews.
document.addEventListener("contextmenu", (event) => {
    if (!event.target.closest("#load-link-form input, #cheat-form input:not([type=hidden]), #cheat-form textarea")) event.preventDefault();
});
const rom = document.createElement('input');
rom.type = 'file';
rom.accept = '.gba,.gb,.gbc,.zip,.7z,.rar';
const gameTitle = $("game-title");
const canvas = $("canvas");
const presenter = createPixelPresenter(canvas);

const wasmRoot = new URL("../mgba/", import.meta.url);
const jsUrl = new URL("mgba.js", wasmRoot);
const wasmUrl = new URL("mgba.wasm", wasmRoot);
const assetVersion = new URL(import.meta.url).searchParams.get("v");
if (assetVersion) {
    jsUrl.searchParams.set("v", assetVersion);
    wasmUrl.searchParams.set("v", assetVersion);
}
const idleScreen = $("idle-screen");
const fullscreenLoadGame = $("fullscreen-load-game");
const enableAudio = $("enable-audio");
let needsAudioGesture = false;
const idleBadge = $("idle-badge");
const idleArea = idleScreen.parentElement;
function fitIdleScreen() {
    const bounds = idleArea.getBoundingClientRect();
    const lcd = canvas.getBoundingClientRect();
    const width = Math.min(lcd.width, lcd.height * 1.5);
    const height = width / 1.5;
    const topAligned = getComputedStyle(canvas).objectPosition.split(" ")[1] === "0%";
    const left = lcd.x - bounds.x + (lcd.width - width) / 2;
    const top = lcd.y - bounds.y + (topAligned ? 0 : (lcd.height - height) / 2);
    idleScreen.style.left = left + "px";
    idleScreen.style.top = top + "px";
    idleScreen.style.width = width + "px";
    idleScreen.style.height = height + "px";
}
const idleObserver = new ResizeObserver(fitIdleScreen);
const idleSvg = createMgbaIdleSvg(jsUrl.href, wasmUrl.href).then(svg => {
    const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    const badge = root.querySelector("svg");
    const background = root.querySelector("rect")?.getAttribute("fill");
    if (!badge || !background) throw new Error("Incomplete WASM idle screen");
    badge.removeAttribute("x");
    badge.removeAttribute("y");
    idleScreen.style.backgroundColor = background;
    const markup = new XMLSerializer().serializeToString(badge);
    idleBadge.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(markup);
    return idleBadge.decode();
}).then(() => true).catch(error => {
    console.warn("[yoGBA] Idle screen unavailable:", error);
    return false;
});
function showIdleScreen() {
    if (!instance) {
        delete document.body.dataset.system;
        presenter?.reset();
    }
    fullscreenLoadGame.hidden = Boolean(instance);
    idleSvg.then(ready => {
        if (instance || !ready) return;
        fitIdleScreen();
        idleScreen.hidden = false;
        idleObserver.observe(canvas);
    });
}

const start = $("start");
const loadGameButton = $("load-game");
const reset = $("reset");
const save = $("save");
const speed = $("speed");
const speedControl = speed.closest(".speed-control");
const speedMenu = $("speed-menu");
const speedOptions = [...speedMenu.querySelectorAll("[data-speed]")];
const normalSpeed = speedOptions.find(option => option.dataset.speed === "1");
let selectedSpeed = normalSpeed;
const getSpeed = () => selectedSpeed.dataset.speed === "unlimited" ? Infinity : Number(selectedSpeed.dataset.speed);
const keepAudioButton = $("keep-audio-speed");
const KEEP_AUDIO_KEY = "yogba-keep-audio-speed";
let keepAudioSpeed = true;
try { keepAudioSpeed = localStorage.getItem(KEEP_AUDIO_KEY) !== "false"; } catch { /* preference is optional */ }
keepAudioButton.setAttribute("aria-pressed", String(keepAudioSpeed));
const status = $("status");
const fps = $("fps");
const saveImport = $("save-import");
const touchPad = $("touch-pad");
const touchDpad = touchPad.querySelector(".dpad");
const touchSystemKeys = [...touchPad.querySelectorAll('[data-control="select"],[data-control="start"]')];
const touchActionKeys = [...touchPad.querySelectorAll(".ab-key[data-control], .shoulder [data-control]")];
const TOUCH_MARGIN = 16;
const TOUCH_UI = "button,input,select,textarea,label,a,dialog";
const touchEditorDialog = $("touch-editor");
const touchContacts = new Map();
const keyDialog = $("key-dialog");
const keyGrid = $("key-grid");
const keyPrompt = $("key-prompt");
const saveDialog = $("save-dialog");
const loadSourceMenu = $("load-source-menu");
const loadSourceOptions = [...loadSourceMenu.querySelectorAll("button")];
let loadSourceTrigger = null;
const loadLinkDialog = $("load-link-dialog");
let slots = null;
let activeGameName = 'game';
let activeSavePath = '';
let hasPlayed = false;
let resumeAfterSlots = false;
let persistenceError = null;
let startupSequence = 0;
let pendingRom = null;

// From MyLibretroDroid/emulator/.../utils/KeymappingUtils.java (DEF_KEYMAPPING).
// Use the Android key mapping rather than the upstream example mapping.
const DEFAULT_KEYS = Object.freeze({
    up: "ArrowUp",
    down: "ArrowDown",
    left: "ArrowLeft",
    right: "ArrowRight",
    a: "KeyZ",
    b: "KeyX",
    l: "KeyA",
    r: "KeyS",
    select: "Backslash",
    start: "Enter",
});

const CORE_ACTIONS = ["up", "down", "left", "right", "a", "b", "l", "r", "select", "start"];
const KEY_LABELS = { up: "上", down: "下", left: "左", right: "右", a: "A", b: "B", l: "L", r: "R", select: "SELECT", start: "START" };
const STORAGE_KEY = "yogba-web:keyboard-v1";

function loadBindings() {
    let saved;
    try {
        saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    } catch {
        return { ...DEFAULT_KEYS };
    }
    if (!saved || typeof saved !== "object") return { ...DEFAULT_KEYS };
    const keys = { ...DEFAULT_KEYS };
    const used = new Set();
    for (const name of Object.keys(DEFAULT_KEYS)) {
        const code = saved[name];
        if (typeof code === "string" && code.length && !used.has(code)) keys[name] = code;
        used.add(keys[name]);
    }
    return keys;
}

let bindings = loadBindings();
let instance = null;
let paused = false;
let overlayPausedCore = null;
let activeFilePicker = null;
let waitingForKey = null;
let gamepadRaf = 0;
let fpsFrames = 0;
let fpsStarted = 0;

let fpsValue = null;
let speedValue = null;
const SHOW_SPEED_KEY = "yogba-show-speed";
let showSpeed = false;
try { showSpeed = localStorage.getItem(SHOW_SPEED_KEY) === "true"; } catch { /* preference is optional */ }

function updateRateDisplay() {
    if (fpsValue === null) {
        fps.hidden = true;
        fps.textContent = "";
        return;
    }
    fps.textContent = showSpeed
        ? "Speed " + Number(speedValue.toFixed(2)) + "x"
        : fpsValue.toFixed(1) + " FPS";
    fps.hidden = false;
}

function updateRateDisplayMode() {
    fps.setAttribute("aria-pressed", String(showSpeed));
    fps.title = showSpeed ? "点击显示 FPS" : "点击显示实际倍速";
}
updateRateDisplayMode();

fps.addEventListener("click", () => {
    showSpeed = !showSpeed;
    try { localStorage.setItem(SHOW_SPEED_KEY, String(showSpeed)); } catch { /* preference is optional */ }
    updateRateDisplayMode();
    updateRateDisplay();
    canvas.focus();
});
for (const type of ["keydown", "keyup"]) {
    fps.addEventListener(type, (event) => event.stopPropagation());
}

function resetFps() {
    fpsFrames = 0;
    fpsStarted = performance.now();
    fpsValue = speedValue = null;
    updateRateDisplay();
}

function recordFrames(count, nativeRate) {
    if (count > 0) hasPlayed = true;
    if (paused || overlayPausedCore) return;
    fpsFrames += count;
    const now = performance.now();
    const elapsed = now - fpsStarted;
    if (elapsed >= 1000) {
        fpsValue = fpsFrames * 1000 / elapsed;
        speedValue = fpsValue / nativeRate;
        updateRateDisplay();
        fpsFrames = 0;
        fpsStarted = now;
    }
}

// Each source (touch pointer or gamepad button) holds one emulated control.
// Multiple simultaneous touch points work, and releasing a finger cannot
// release a control that another finger or a gamepad button is still holding.
const sources = new Map();

function dispatchControl(control, down) {
    const code = bindings[control];
    window.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", {
        code,
        bubbles: true,
        cancelable: true,
    }));
}

function setSource(source, control) {
    const previous = sources.get(source);
    if (previous === (control || undefined)) return;

    if (previous) {
        sources.delete(source);
        if (![...sources.values()].includes(previous)) dispatchControl(previous, false);
    }
    if (control) {
        const alreadyDown = [...sources.values()].includes(control);
        sources.set(source, control);
        if (!alreadyDown) dispatchControl(control, true);
    }
    refreshTouchButtons();
}

function releaseSources() {
    clearTouchPointers();
    for (const source of [...sources.keys()]) setSource(source, null);
}

function refreshTouchButtons() {
    const down = new Set(sources.values());
    for (const button of touchPad.querySelectorAll("[data-control]")) {
        button.classList.toggle("pressed", down.has(button.dataset.control));
    }
}

function applyBindings() {
    releaseSources();
    if (instance) {
        const map = {};
        for (const name of CORE_ACTIONS) map[name] = bindings[name];
        instance.setControls({ keys: map });
    }
    for (const button of keyGrid.querySelectorAll("[data-map]")) {
        button.querySelector("kbd").textContent = displayKey(bindings[button.dataset.map]);
    }
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(bindings));
    } catch {
        // Keyboard mapping still works when browser persistence is blocked.
    }
}

function displayKey(code) {
    const names = {
        ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
        Backslash: "\\", Enter: "Enter", Insert: "Ins",
        ShiftLeft: "左 Shift", ShiftRight: "右 Shift",
        Space: "空格",
    };
    return names[code] || code.replace(/^Key/, "").replace(/^Digit/, "");
}

function showStatus(message, error = false) {
    status.textContent = message;
    status.toggleAttribute("data-error", error);
}

function enableActions(ready) {
    for (const button of [reset, save, speed, $("save-export")]) button.disabled = !ready;
    if (!ready) closeSpeedMenu();
    keepAudioButton.disabled = !ready;
    $("cheat-menu").disabled = !ready || !instance;
    saveImport.disabled = !ready;
}

function download(data, filename, type = "application/octet-stream") {
    const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function startGame(selectedRom = rom.files[0], showAudioPrompt = false) {
    if (!selectedRom) {
        showStatus("请选择 .gba、.gb、.gbc、.zip、.7z 或 .rar 游戏文件。", true);
        return;
    }
    if (start.disabled) { pendingRom = selectedRom; return; }

    const sequence = ++startupSequence;
    needsAudioGesture = false;
    updateAudioPrompt();
    let audioActivated = false;
    start.disabled = true;
    fullscreenLoadGame.disabled = true;
    enableActions(false);
    resetFps();
    showStatus("正在加载 mGBA 核心……");

    let replacingGame = false;
    try {
        const archive = isExtraArchive(selectedRom.name);
        if (!archive && !/\.(gba|gbc?|zip)$/i.test(selectedRom.name)) {
            throw new Error('不支持的游戏格式，请选择 .gba、.gb、.gbc、.zip、.7z 或 .rar 文件');
        }
        const extracted = archive ? await openArchiveRom(selectedRom) : await extractRom(
            new Uint8Array(await selectedRom.arrayBuffer()), /\.zip$/i.test(selectedRom.name),
        );
        if (sequence !== startupSequence) return;
        const romBytes = extracted.bytes;
        replacingGame = true;
        if (instance) {
            releaseSources();
            instance.pause();
            resetFps();
            cancelAnimationFrame(gamepadRaf);
            try {
                if (hasPlayed) await slots.captureAuto();
                await slots.dispose();
                await instance.destroy();
                slots = null;
                instance = null;
            } catch (error) {
                if (slots) { paused = true; start.textContent = '继续'; enableActions(true); startGamepadPolling(); }
                throw error;
            }
        }

        hasPlayed = false;
        persistenceError = null;
        activeGameName = (extracted.name || selectedRom.name).split(/[\\/]/).pop().replace(/\.(gba|gbc?|zip)$/i, '').replace(/[\\/\u0000-\u001f]/g, '_') || 'game';
        const isGb = /\.gbc?$/i.test(extracted.name || selectedRom.name);
        const namespace = (isGb ? "yogba-direct-gb-" : "yogba-direct-") + activeGameName;
        // A separate OPFS directory avoids collisions with existing GBA names.
        activeSavePath = (isGb ? "mgba-gb/" : "mgba/") + namespace;

        instance = await createMgbaCore({
            canvas,
            jsUrl: jsUrl.href,
            wasmUrl: wasmUrl.href,
            rom: romBytes,
            expectedSystem: isGb ? 'gb' : 'gba',
            bios: null,
            persist: true,
            storagePath: activeSavePath,
            gameName: activeGameName,
            onPersistenceError(error) {
                persistenceError = error;
                showStatus('本地存档保存或恢复失败：' + error.message, true);
            },
            settingsKey: namespace,
            options: {
                system: isGb ? "auto" : "gba",
                logLevel: "off",
                // Android swaps physical gamepad A/B. We poll the pad below
                // to apply that mapping instead of the reference SDK's mapping.
                gamepads: false,
            },
            onVideoFrame: presenter?.present,
            onFrames: recordFrames,
            onAudioStateChange: showAudioPrompt ? state => {
                if (sequence !== startupSequence || audioActivated) return;
                audioActivated = state === "running";
                needsAudioGesture = state === "suspended";
                updateAudioPrompt();
            } : undefined,
        });

        document.body.dataset.system = instance.system;
        slots = createSaveSlots({ core: instance, canvas, path: activeSavePath, gameName: activeGameName,
            dialog: saveDialog, notify: showStatus, present: presenter?.present });

        applyBindings();
        setSpeedOption(normalSpeed);
        instance.setKeepAudioSpeed(keepAudioSpeed);
        let autoRestored = false;
        let autoRestoreError = null;
        showStatus("正在恢复自动存档……");
        try {
            autoRestored = await slots.restoreAuto();
        } catch (error) {
            autoRestoreError = error;
        }
        paused = false;
        resetFps();
        overlayPausedCore = null;
        cheats.bind(instance, activeSavePath);
        instance.start();
        syncOverlayPause();
        idleScreen.hidden = true;
        fullscreenLoadGame.hidden = true;
        idleObserver.disconnect();
        gameTitle.textContent = '悠GBA - ' + selectedRom.name;
        document.title = gameTitle.textContent;
        start.textContent = "暂停";
        enableActions(true);
        startGamepadPolling();
        if (autoRestoreError) showStatus('游戏已启动；自动存档恢复失败：' + autoRestoreError.message, true);
        else if (persistenceError) showStatus('游戏已启动；本地存档恢复失败：' + persistenceError.message, true);
        else if (autoRestored) showStatus("已恢复自动存档");
        else showStatus("已启动：" + selectedRom.name);
        canvas.focus();
    } catch (error) {
        if (sequence !== startupSequence) return;
        if (!instance) showIdleScreen();
        console.error("[YO-GBA] Startup failed", error);
        showStatus("加载失败：" + (error?.message || String(error)), true);
        resetFps();
        if (instance && slots) {
            if (replacingGame) {
                releaseSources();
                instance.pause();
                paused = true;
                start.textContent = '继续';
            }
            enableActions(true);
            startGamepadPolling();
        }
    } finally {
        if (sequence === startupSequence) {
            start.disabled = false;
            fullscreenLoadGame.disabled = false;
            syncOverlayPause();
        }
        if (pendingRom && !start.disabled) {
            const nextRom = pendingRom;
            pendingRom = null;
            queueMicrotask(() => { void startGame(nextRom); });
        }
    }
}

function toggleGame() {
    if (!instance) {
        if (!rom.files.length) toggleLoadSourceMenu(start);
        else void startGame();
        return;
    }
    if (paused) {
        paused = false;
        resetFps();
        if (!overlayPausedCore) instance.resume();
        start.textContent = "暂停";
        showStatus("已继续运行");
        canvas.focus();
    } else {
        releaseSources();
        instance.pause();
        paused = true;
        start.textContent = "继续";
        resetFps();
        showStatus("已暂停");
        void saveAutomatic();
        canvas.focus();
    }
    updateAudioPrompt();
}

const mobileMenu = $("mobile-menu");
const cheatDialog = $("cheat-dialog");
const cheats = createCheatDialog({ dialog: cheatDialog, onPause: syncOverlayPause,
    onPersistenceError: message => showStatus(message, true) });
$("cheat-menu").addEventListener("click", () => {
    if (cheats.open()) mobileMenu.close();
});
const menuToggles = [$("mobile-menu-toggle"), $("touch-menu-toggle"), $("fullscreen-menu-toggle")];
const fullscreenActions = $("fullscreen-actions");

const appearanceRoot = document.documentElement;
const isTouchDevice = () => appearanceRoot.classList.contains("touch-device");

// Only the standalone fullscreen menu on touch devices is draggable.
function setupFloatingMenu(button) {
    const container = button.parentElement;
    const inset = 8, threshold = 6;
    let position = null, drag = null, suppressClick = false;

    function place(clientX, clientY) {
        if (!isTouchDevice() || !button.offsetWidth || (!position && clientX === undefined)) return;
        const rect = container.getBoundingClientRect();
        const minX = Math.min(inset, Math.max(0, rect.width - button.offsetWidth) / 2);
        const minY = Math.min(inset, Math.max(0, rect.height - button.offsetHeight) / 2);
        const travelX = Math.max(0, rect.width - button.offsetWidth - 2 * minX);
        const travelY = Math.max(0, rect.height - button.offsetHeight - 2 * minY);
        if (clientX !== undefined) {
            const fraction = (value, span) => span ? Math.max(0, Math.min(1, value / span)) : 0;
            position = {
                x: fraction(clientX - rect.left - minX, travelX),
                y: fraction(clientY - rect.top - minY, travelY),
            };
        }
        button.style.setProperty("--floating-menu-left", minX + position.x * travelX + "px");
        button.style.setProperty("--floating-menu-top", minY + position.y * travelY + "px");
    }

    button.addEventListener("pointerdown", event => {
        if (!isTouchDevice() || !event.isPrimary || event.button !== 0) return;
        const rect = button.getBoundingClientRect();
        suppressClick = false;
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
        button.setPointerCapture(event.pointerId);
    });
    button.addEventListener("pointermove", event => {
        if (drag?.id !== event.pointerId) return;
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        if (!suppressClick && Math.hypot(dx, dy) < threshold) return;
        suppressClick = true;
        place(drag.left + dx, drag.top + dy);
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
        button.addEventListener(type, event => { if (drag?.id === event.pointerId) drag = null; });
    }
    button.addEventListener("click", event => {
        if (!suppressClick || event.detail === 0) return;
        suppressClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
    }, true);
    button.addEventListener("contextmenu", event => { if (isTouchDevice()) event.preventDefault(); });
    const observer = new ResizeObserver(() => place());
    observer.observe(container);
    observer.observe(button);
    new MutationObserver(() => place()).observe(appearanceRoot, { attributes: true, attributeFilter: ["class"] });
}
setupFloatingMenu($("fullscreen-menu-toggle"));
const controlModes = [["auto", "自动"], ["keyboard", "键盘"], ["touch", "触控"]];
const CONTROL_MODE_KEY = "yogba-control-mode";
let controlModeIndex = 0;
let moveMenuFocus = false;
try {
    const saved = localStorage.getItem(CONTROL_MODE_KEY);
    controlModeIndex = Math.max(0, controlModes.findIndex(([mode]) => mode === saved));
} catch { /* preference is optional */ }

function applyControlMode() {
    const [mode, label] = controlModes[controlModeIndex];
    const showTouch = touchEditorDialog.open || mode === "touch" || (mode === "auto" && isTouchDevice());
    if (!showTouch) clearTouchPointers();
    if (mobileMenu.open && document.body.classList.contains("controls-touch") !== showTouch) moveMenuFocus = true;
    document.body.classList.toggle("controls-touch", showTouch);
    document.body.classList.toggle("controls-keyboard", !showTouch);
    $("control-mode-value").textContent = label;
}

$("control-mode").addEventListener("click", () => {
    controlModeIndex = (controlModeIndex + 1) % controlModes.length;
    try { localStorage.setItem(CONTROL_MODE_KEY, controlModes[controlModeIndex][0]); } catch { /* preference is optional */ }
    applyControlMode();
});
new MutationObserver(applyControlMode).observe(appearanceRoot, { attributes: true, attributeFilter: ["class"] });
applyControlMode();
appearanceRoot.classList.remove("startup-touch");

function updateAudioPrompt() {
    enableAudio.hidden = !needsAudioGesture || paused || Boolean(overlayPausedCore);
}

enableAudio.addEventListener("click", () => {
    instance?.resumeAudio();
    canvas.focus();
});

function syncOverlayPause() {
    // Keep a temporary hold separate from manual pause and tie it to this ROM.
    if (overlayPausedCore !== instance) overlayPausedCore = null;
    if (!instance) return;
    if (activeFilePicker || !speedMenu.hidden || mobileMenu.open || keyDialog.open || !loadSourceMenu.hidden || loadLinkDialog.open || cheatDialog.open || touchEditorDialog.open) {
        if (overlayPausedCore) return;
        overlayPausedCore = instance;
        releaseSources();
        instance.pause();
        resetFps();
    } else if (overlayPausedCore && !start.disabled) {
        overlayPausedCore = null;
        if (!paused) {
            resetFps();
            instance.resume();
        }
    }
    updateAudioPrompt();
}
const touchLayoutEditor = createTouchLayout({
    pad: touchPad, dialog: touchEditorDialog, canvas,
    hasGame: () => Boolean(instance),
    onOpen() {
        applyControlMode();
        syncOverlayPause();
    },
    onClose() {
        applyControlMode();
        syncOverlayPause();
        if (instance) canvas.focus({ preventScroll: true });
        else menuToggles.find(button => button.getClientRects().length)?.focus({ preventScroll: true });
    },
});
$("touch-settings").addEventListener("click", touchLayoutEditor.open);

const fullscreenControls = [speedControl, $("fullscreen")].map(control => {
    const anchor = document.createComment(control.id || "speed-control");
    control.before(anchor);
    return { control, anchor };
});
for (const toggle of menuToggles) toggle.addEventListener("click", () => {
    releaseSources();
    orientationError.hidden = true;
    updateOrientationButton();
    mobileMenu.showModal();
    syncOverlayPause();
    for (const toggle of menuToggles) toggle.setAttribute("aria-expanded", "true");
});
$("mobile-menu-close").addEventListener("click", () => mobileMenu.close());
mobileMenu.addEventListener("close", () => {
    closeSpeedMenu();
    for (const toggle of menuToggles) toggle.setAttribute("aria-expanded", "false");
    syncOverlayPause();
    if (moveMenuFocus) {
        moveMenuFocus = false;
        if (!document.querySelector("dialog[open]")) menuToggles.find(toggle => toggle.getClientRects().length)?.focus();
    }
});
mobileMenu.addEventListener("click", (event) => {
    if (event.target === mobileMenu) {
        const rect = mobileMenu.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
            mobileMenu.close();
        }
    } else if (event.target.closest("[data-close-menu], #fullscreen")) {
        // Close before the original handler runs so it can open its own dialog or file picker.
        mobileMenu.close();
    }
}, { capture: true });
for (const type of ["keydown", "keyup"]) {
    mobileMenu.addEventListener(type, event => event.stopPropagation());
}


const fullscreenButton = $("fullscreen");
const fullscreenRoot = document.documentElement;
const activeFullscreen = () => document.fullscreenElement || document.webkitFullscreenElement;
const orientationButton = $("fullscreen-orientation");
const orientationError = $("fullscreen-orientation-error");
const landscapeViewport = matchMedia("(orientation: landscape)");
const orientationApi = window.screen.orientation;
let orientationLock;
let orientationUnsupported = false;

function updateOrientationButton() {
    orientationButton.hidden = !activeFullscreen() || !isTouchDevice() || orientationUnsupported ||
        typeof orientationApi?.lock !== "function" || typeof orientationApi?.unlock !== "function";
    orientationButton.disabled = Boolean(orientationLock?.pending);
    orientationButton.textContent = landscapeViewport.matches ? "切换竖屏" : "切换横屏";
}

orientationButton.addEventListener("click", async () => {
    if (orientationButton.hidden || orientationLock?.pending || !activeFullscreen()) return;
    const request = { pending: true };
    orientationLock = request;
    orientationError.hidden = true;
    updateOrientationButton();
    try {
        await orientationApi.lock(landscapeViewport.matches ? "portrait" : "landscape");
        if (orientationLock === request && mobileMenu.open) mobileMenu.close();
    } catch (error) {
        if (orientationLock !== request) return;
        if (error.name === "NotSupportedError") {
            orientationUnsupported = true;
            if (mobileMenu.open) $("mobile-menu-close").focus();
        }
        orientationError.textContent = "浏览器未能切换屏幕方向，可手动旋转设备。";
        orientationError.hidden = false;
    } finally {
        request.pending = false;
        updateOrientationButton();
    }
});
landscapeViewport.addEventListener("change", updateOrientationButton);

function updateFullscreenButton() {
    const active = Boolean(activeFullscreen());
    fullscreenButton.textContent = active ? "退出全屏" : "全屏";
    fullscreenButton.setAttribute("aria-pressed", String(active));
    updateOrientationButton();
    const changed = document.body.classList.contains("fullscreen-layout") !== active;
    if (!changed) return;
    clearTouchPointers();
    closeSpeedMenu();
    closeLoadSourceMenu();
    document.body.classList.toggle("fullscreen-layout", active);
    fullscreenActions.hidden = !active;
    if (active) {
        if (instance && paused && !start.disabled) toggleGame();
    } else {
        if (orientationLock) {
            orientationLock = undefined;
            try {
                orientationApi.unlock();
            } catch {
                // Fullscreen exit also releases the browser's default orientation lock.
            }
            updateOrientationButton();
        }
        if (mobileMenu.open) mobileMenu.close();
        if (cheatDialog.open) cheatDialog.close();
    }
    for (const { control, anchor } of fullscreenControls) {
        if (!active) anchor.after(control);
        else if (control === speedControl) fullscreenActions.prepend(control);
        else fullscreenActions.append(control);
    }
}
fullscreenButton.addEventListener("click", async () => {
    try {
        if (activeFullscreen()) {
            const exit = document.exitFullscreen || document.webkitExitFullscreen;
            if (exit) await exit.call(document);
        } else {
            const enter = fullscreenRoot.requestFullscreen || fullscreenRoot.webkitRequestFullscreen;
            if (!enter || (document.fullscreenEnabled === false && !document.webkitFullscreenEnabled)) {
                showStatus("当前浏览器不支持网页全屏。", true);
                return;
            }
            await enter.call(fullscreenRoot);
        }
    } catch {
        showStatus("无法切换全屏，请检查浏览器是否允许网页全屏。", true);
    }
});
for (const type of ["keydown", "keyup"]) {
    fullscreenButton.addEventListener(type, event => event.stopPropagation());
}
document.addEventListener("fullscreenchange", updateFullscreenButton);
document.addEventListener("webkitfullscreenchange", updateFullscreenButton);
updateFullscreenButton();

start.addEventListener("click", toggleGame);
for (const trigger of [loadGameButton, fullscreenLoadGame]) {
    trigger.addEventListener("click", () => toggleLoadSourceMenu(trigger));
}
for (const trigger of [loadGameButton, fullscreenLoadGame, start]) {
    trigger.addEventListener("keydown", event => {
        if ((trigger === start && instance) || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        openLoadSourceMenu(trigger, event.key === "ArrowUp" ? loadSourceOptions.at(-1) : loadSourceOptions[0]);
    });
}

function positionLoadSourceMenu() {
    if (loadSourceMenu.hidden) return;
    const anchor = loadSourceTrigger.getBoundingClientRect();
    const { width, height } = loadSourceMenu.getBoundingClientRect();
    const inset = 8, gap = 4;
    let alignedLeft = anchor.right - width;
    if (loadSourceTrigger === start) alignedLeft = anchor.left;
    else if (loadSourceTrigger === fullscreenLoadGame) alignedLeft = anchor.left + (anchor.width - width) / 2;
    const left = Math.max(inset, Math.min(alignedLeft, window.innerWidth - width - inset));
    const top = anchor.bottom + gap + height <= window.innerHeight - inset
        ? anchor.bottom + gap
        : Math.max(inset, anchor.top - gap - height);
    loadSourceMenu.style.left = left + "px";
    loadSourceMenu.style.top = top + "px";
}

function openLoadSourceMenu(trigger, option = loadSourceOptions[0]) {
    if (start.disabled || activeFilePicker) return;
    if (loadSourceTrigger && loadSourceTrigger !== trigger) closeLoadSourceMenu(false, false);
    loadSourceTrigger = trigger;
    trigger.setAttribute("aria-expanded", "true");
    loadSourceMenu.hidden = false;
    positionLoadSourceMenu();
    syncOverlayPause();
    option.focus({ preventScroll: true });
}

function closeLoadSourceMenu(restoreFocus = false, syncPause = true) {
    if (loadSourceMenu.hidden) return;
    const trigger = loadSourceTrigger;
    loadSourceTrigger = null;
    loadSourceMenu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
    if (syncPause) syncOverlayPause();
}

function toggleLoadSourceMenu(trigger) {
    if (loadSourceTrigger === trigger) closeLoadSourceMenu(true);
    else openLoadSourceMenu(trigger);
}

$("choose-game-file").addEventListener("click", () => {
    closeLoadSourceMenu(true, false);
    chooseRom();
    syncOverlayPause();
});
loadSourceMenu.addEventListener("keydown", event => {
    event.stopPropagation();
    const index = loadSourceOptions.indexOf(event.target);
    if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        closeLoadSourceMenu(true);
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const next = event.key === "Home" ? 0 : event.key === "End" ? loadSourceOptions.length - 1 :
            (index + (event.key === "ArrowDown" ? 1 : loadSourceOptions.length - 1)) % loadSourceOptions.length;
        loadSourceOptions[next].focus({ preventScroll: true });
    }
});
loadSourceMenu.addEventListener("keyup", event => event.stopPropagation());
loadSourceMenu.addEventListener("focusout", event => {
    if (event.relatedTarget !== loadSourceTrigger && !loadSourceMenu.contains(event.relatedTarget)) closeLoadSourceMenu();
});
document.addEventListener("pointerdown", event => {
    if (event.target !== loadSourceTrigger && !loadSourceMenu.contains(event.target)) closeLoadSourceMenu();
});
window.addEventListener("scroll", positionLoadSourceMenu);
window.addEventListener("resize", positionLoadSourceMenu);

const loadLinkForm = $("load-link-form");
const loadLinkNote = $("load-link-note");
const loadLinkPreviewText = loadLinkNote.textContent;
const loadLinkUrl = $("load-link-url");
const loadLinkPassword = $("load-link-password");
const CLOUD_PARSER = "https://lz0.qaiu.top/json/parser";
const loadLinkSubmit = loadLinkForm.querySelector('button[type="submit"]');
const MAX_LINK_BYTES = 128 * 1024 * 1024;
let linkRequest = null;

function normalizeDirectLink(url) {
    if (url.hostname !== "github.com" || url.port) return url;
    const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/raw\/(.+)$/);
    if (!match) return url;
    // GitHub's public /raw/ redirect does not allow cross-origin fetches.
    const raw = new URL("https://raw.githubusercontent.com");
    raw.pathname = "/" + match.slice(1).join("/");
    return raw;
}

function cloudShare(url) {
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    const host = url.hostname;
    if (/\.(gba|gbc?|zip|7z|rar)$/i.test(url.pathname)) return false;
    return /(?:^|\.)(?:lanzou[a-z]?\.com|ilanzou\.com|feijipan\.com)$/.test(host);
}

async function resolveCloudLink(url, password, signal) {
    const request = new URL(CLOUD_PARSER);
    request.searchParams.set("url", url.href);
    if (password) request.searchParams.set("pwd", password);
    let response;
    try {
        response = await fetch(request, { signal, credentials: "omit", cache: "no-store", referrerPolicy: "origin", redirect: "error" });
    } catch (error) {
        if (signal.aborted) throw error;
        throw new Error("无法连接云盘解析服务，请稍后重试。");
    }
    if (!response.ok) throw new Error("解析出错。");
    let result;
    try { result = await response.json(); } catch { throw new Error("云盘解析服务返回了无效结果。"); }
    if (!result?.success || result.code !== 200 || !result.data?.directLink) {
        const message = String(result?.msg || "");
        if (/登录|授权|会员|风控|cookie|authorization/i.test(message)) throw new Error("该分享需要登录、授权或会员，网页无法代为下载。");
        if (/密码|提取码|password/i.test(message)) throw new Error("请检查分享密码或提取码。");
        if (/文件夹|目录|folder/i.test(message)) throw new Error("暂不支持文件夹，请使用单个游戏文件的分享链接。");
        throw new Error("未取得下载链接，请确认单文件分享有效、公开或密码正确。");
    }
    let direct;
    try { direct = new URL(result.data.directLink); } catch { /* invalid result */ }
    if (!direct || direct.protocol !== "https:" || direct.username || direct.password) {
        throw new Error("解析出错。");
    }
    return { url: direct, filename: result.data.fileInfo?.fileName };
}

function linkDownloadName(response, url, filename) {
    const disposition = response.headers.get("Content-Disposition") || "";
    const encoded = disposition.match(/(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i)?.[1];
    const literal = disposition.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/i);
    const path = value => new URL(value).pathname.split("/").filter(Boolean).pop() || "";
    const decode = name => {
        try { return decodeURIComponent(name); } catch { return name; }
    };
    const names = [typeof filename === "string" ? filename : "", encoded && decode(encoded.trim()), literal?.[1] ?? literal?.[2],
        decode(path(response.url || url.href)), decode(path(url.href))].filter(Boolean)
        .map(name => name.trim().split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, ""));
    return names.find(name => /\.(gba|gbc?|zip|7z|rar)$/i.test(name)) || names.find(Boolean) || "game";
}

function linkedRomType(bytes) {
    const match = (offset, ...signature) => signature.every((value, i) => bytes[offset + i] === value);
    if (match(0, 0x50, 0x4b, 3, 4) || match(0, 0x50, 0x4b, 5, 6)) return "zip";
    if (match(0, 0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)) return "7z";
    if (match(0, 0x52, 0x61, 0x72, 0x21, 0x1a, 0x07)) return "rar";
    if (bytes.length >= 0x150 && match(0x104, 0xce, 0xed, 0x66, 0x66)) return bytes[0x143] & 0x80 ? "gbc" : "gb";
    if (bytes.length >= 0xc0 && bytes[0xb2] === 0x96) return "gba";
    return null;
}

async function fetchLinkedRom(url, signal, filename) {
    let response;
    try {
        response = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
    } catch (error) {
        if (signal.aborted) throw error;
        throw new Error("无法下载：请检查链接和网络，跨站直链需允许 CORS。");
    }
    if (!response.ok || response.status === 206) throw new Error("下载失败（HTTP " + response.status + "）。");
    if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() === "text/html") {
        throw new Error("链接返回的是网页，请填写游戏文件的下载直链。");
    }
    if (Number(response.headers.get("Content-Length")) > MAX_LINK_BYTES) throw new Error("文件超过 128 MiB。");
    const reader = response.body.getReader();
    const parts = [];
    let size = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_LINK_BYTES) throw new Error("文件超过 128 MiB。");
            parts.push(value);
        }
    } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }
    const blob = new Blob(parts);
    const type = linkedRomType(new Uint8Array(await blob.slice(0, 0x150).arrayBuffer()));
    if (!type) throw new Error("下载内容不是可识别的 ROM 或压缩包。");
    let name = linkDownloadName(response, url, filename);
    // Retain a declared GB family suffix (which also determines the save namespace).
    if ((type === "gb" || type === "gbc") ? !/\.gbc?$/i.test(name) : !name.toLowerCase().endsWith("." + type)) {
        name = name.replace(/\.(gba|gbc?|zip|7z|rar)$/i, "") + "." + type;
    }
    return new File([blob], name);
}

$("choose-game-link").addEventListener("click", () => {
    closeLoadSourceMenu(true, false);
    loadLinkDialog.showModal();
    syncOverlayPause();
});
$("load-link-close").addEventListener("click", () => loadLinkDialog.close());
loadLinkForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (linkRequest) return;
    let url;
    try { url = new URL(loadLinkUrl.value.trim()); } catch { /* handled below */ }
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        loadLinkNote.textContent = "请输入不含用户名或密码的 HTTP/HTTPS 直链。";
        return;
    }
    const request = new AbortController();
    linkRequest = request;
    const share = cloudShare(url);
    const password = share ? loadLinkPassword.value.trim() : "";
    loadLinkUrl.readOnly = loadLinkPassword.readOnly = loadLinkSubmit.disabled = true;
    loadLinkNote.textContent = share ? "正在解析云盘链接…" : "正在下载…";
    let timedOut = false;
    const timeout = setTimeout(() => {
        timedOut = true;
        request.abort();
    }, 90000);
    try {
        const source = share ? await resolveCloudLink(url, password, request.signal) : { url: normalizeDirectLink(url) };
        if (linkRequest !== request || !loadLinkDialog.open || request.signal.aborted) return;
        loadLinkNote.textContent = "正在下载…";
        const file = await fetchLinkedRom(source.url, request.signal, source.filename);
        if (linkRequest !== request || !loadLinkDialog.open || request.signal.aborted) return;
        loadLinkDialog.close();
        // Start before the dialog's close event so the old game stays paused.
        void startGame(file, true);
    } catch (error) {
        if (linkRequest === request && loadLinkDialog.open) {
            loadLinkNote.textContent = timedOut ? "下载超时，请重试。" : error.message || "下载失败，请重试。";
        }
    } finally {
        clearTimeout(timeout);
        if (linkRequest === request) {
            linkRequest = null;
            loadLinkUrl.readOnly = loadLinkPassword.readOnly = loadLinkSubmit.disabled = false;
        }
    }
});
loadLinkDialog.addEventListener("close", () => {
    linkRequest?.abort();
    linkRequest = null;
    loadLinkUrl.readOnly = loadLinkPassword.readOnly = loadLinkSubmit.disabled = false;
    loadLinkForm.reset();
    loadLinkNote.textContent = loadLinkPreviewText;
});
loadLinkDialog.addEventListener("close", syncOverlayPause);
for (const type of ["keydown", "keyup"]) {
    loadLinkDialog.addEventListener(type, event => event.stopPropagation());
}

function chooseFile(input, onFile) {
    if (activeFilePicker || navigator.userActivation?.isActive === false) return;
    activeFilePicker = input;
    syncOverlayPause();

    function finish(event) {
        input.removeEventListener("cancel", finish);
        input.removeEventListener("change", finish);
        activeFilePicker = null;
        try {
            // The selected-file handlers take over the pause before their first await.
            if (event?.type === "change" && input.files[0]) onFile(input.files[0]);
        } finally {
            syncOverlayPause();
        }
    }

    input.addEventListener("cancel", finish);
    input.addEventListener("change", finish);
    try {
        if (typeof input.showPicker === "function") input.showPicker();
        else input.click();
    } catch {
        finish();
        showStatus("无法打开文件选择器", true);
    }
}

function chooseRom() {
    chooseFile(rom, file => {
        if (isExtraArchive(file.name)) rom.value = "";
        void startGame(file);
    });
}

keepAudioButton.addEventListener("click", () => {
    if (!instance) return;
    keepAudioSpeed = !keepAudioSpeed;
    instance.setKeepAudioSpeed(keepAudioSpeed);
    keepAudioButton.setAttribute("aria-pressed", String(keepAudioSpeed));
    try { localStorage.setItem(KEEP_AUDIO_KEY, String(keepAudioSpeed)); } catch { /* preference is optional */ }
    canvas.focus();
});
for (const type of ["keydown", "keyup"]) {
    keepAudioButton.addEventListener(type, (event) => event.stopPropagation());
}

function closeSpeedMenu(restoreFocus = false) {
    if (speedMenu.hidden) return;
    speedMenu.hidden = true;
    speed.setAttribute("aria-expanded", "false");
    if (restoreFocus) speed.focus();
    syncOverlayPause();
}

function positionSpeedMenu() {
    if (speedMenu.hidden) return;
    const trigger = speed.getBoundingClientRect();
    const clip = (speedControl.closest(".mobile-menu-actions") || speedControl.closest(".player")).getBoundingClientRect();
    const above = trigger.top - Math.max(0, clip.top) - 8;
    const below = Math.min(window.innerHeight, clip.bottom) - trigger.bottom - 8;
    const opensUp = below < speedMenu.scrollHeight && above > below;
    speedMenu.classList.toggle("opens-up", opensUp);
    speedMenu.style.setProperty("--speed-menu-height", Math.max(0, opensUp ? above : below) + "px");
}

function focusSpeedOption(option) {
    option.focus({ preventScroll: true });
    const bounds = option.getBoundingClientRect();
    const menuBounds = speedMenu.getBoundingClientRect();
    const top = menuBounds.top + speedMenu.clientTop;
    const bottom = top + speedMenu.clientHeight;
    if (bounds.top < top) speedMenu.scrollTop -= top - bounds.top;
    else if (bounds.bottom > bottom) speedMenu.scrollTop += bounds.bottom - bottom;
}

function openSpeedMenu(option = selectedSpeed) {
    if (speed.disabled) return;
    releaseSources();
    speedMenu.hidden = false;
    syncOverlayPause();
    speed.setAttribute("aria-expanded", "true");
    positionSpeedMenu();
    focusSpeedOption(option);
}

function setSpeedOption(option) {
    selectedSpeed.setAttribute("aria-checked", "false");
    selectedSpeed = option;
    option.setAttribute("aria-checked", "true");
    instance.setSpeed(getSpeed());
    $("speed-value").textContent = option.textContent;
    resetFps();
}

speed.addEventListener("click", () => {
    if (speedMenu.hidden) openSpeedMenu();
    else closeSpeedMenu(true);
});
speedMenu.addEventListener("click", (event) => {
    const option = event.target.closest("[data-speed]");
    if (!instance || speed.disabled || !option) return;
    setSpeedOption(option);
    const label = option.textContent;
    showStatus("倍速：" + label);
    closeSpeedMenu();
    if (mobileMenu.open) speed.focus();
    else canvas.focus();
});
speedControl.addEventListener("keydown", (event) => {
    event.stopPropagation();
    const current = speedOptions.indexOf(event.target);
    const { key } = event;
    if (key === "Escape" && !speedMenu.hidden) {
        event.preventDefault();
        closeSpeedMenu(true);
    } else if (key === "Tab" && current >= 0) {
        closeSpeedMenu(true);
    } else if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") {
        event.preventDefault();
        const index = key === "Home" ? 0 : key === "End" ? speedOptions.length - 1 :
            current < 0 ? speedOptions.indexOf(selectedSpeed) :
            (current + (key === "ArrowDown" ? 1 : speedOptions.length - 1)) % speedOptions.length;
        if (speedMenu.hidden) openSpeedMenu(speedOptions[index]);
        else focusSpeedOption(speedOptions[index]);
    }
});
speedControl.addEventListener("keyup", event => event.stopPropagation());
speedControl.addEventListener("focusout", (event) => {
    if (!speedControl.contains(event.relatedTarget)) closeSpeedMenu();
});
document.addEventListener("pointerdown", (event) => {
    if (!speedControl.contains(event.target)) closeSpeedMenu();
});
mobileMenu.querySelector(".mobile-menu-actions").addEventListener("scroll", positionSpeedMenu);
window.addEventListener("resize", () => {
    positionSpeedMenu();
    if (!speedMenu.hidden && speedMenu.contains(document.activeElement)) focusSpeedOption(document.activeElement);
});

reset.addEventListener("click", () => {
    if (!instance) return;
    releaseSources();
    instance.reset();
    if (paused) toggleGame();
    showStatus("已重置游戏");
    canvas.focus();
});

save.addEventListener("click", async () => {
    if (!instance || !slots) return;
    releaseSources();
    resumeAfterSlots = !paused;
    instance.pause();
    paused = true;
    resetFps();
    start.textContent = '继续';
    saveDialog.returnValue = '';
    saveDialog.showModal();
    try {
        await slots.open();
    } catch (error) {
        showStatus("保存失败：" + error.message, true);
    }
});

$("save-close").addEventListener('click', () => saveDialog.close());
saveDialog.addEventListener('close', async () => {
    start.disabled = true;
    enableActions(false);
    await slots?.flush();
    if ((resumeAfterSlots || saveDialog.returnValue === 'loaded') && instance) { paused = false; resetFps(); if (!overlayPausedCore) instance.resume(); start.textContent = '暂停'; }
    resumeAfterSlots = false;
    start.disabled = false;
    enableActions(!!instance);
    syncOverlayPause();
    canvas.focus();
    if (pendingRom) {
        const nextRom = pendingRom;
        pendingRom = null;
        void startGame(nextRom);
    }
});

let importingSave = false;
async function saveAutomatic() {
    if (!instance || !slots || !hasPlayed || importingSave) return;
    try { await Promise.all([slots.captureAuto(), instance.persistSram()]); }
    catch (error) { showStatus('自动存档失败：' + error.message, true); }
}

$("save-export").addEventListener('click', async () => {
    if (!instance) return;
    try {
        await instance.persistSram();
        const archive = await exportSaveArchive(activeSavePath, activeGameName, instance.system);
        download(archive, activeGameName + '_save.zip', 'application/zip');
        showStatus('已导出存档 ZIP');
    } catch (error) { showStatus('导出失败：' + error.message, true); }
});

saveImport.addEventListener('click', () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = saveImportAccept(instance?.system);
    chooseFile(picker, async file => {
        const core = instance;
        if (!core) return;
        importingSave = true;
        start.disabled = true;
        enableActions(false);
        releaseSources();
        core.pause();
        resetFps();
        try {
            await slots.flush();
            const result = await importSaveFile(file, {
                path: activeSavePath,
                gameName: activeGameName,
                core,
            });
            if (result.archive) {
                await slots.reload();
                if (result.hasAuto) {
                    await slots.restoreAuto();
                    hasPlayed = true;
                }
                showStatus(`已导入存档：${result.count} 个文件`);
            } else {
                hasPlayed = true;
                paused = false;
                start.textContent = '暂停';
                if (result.warnings) console.warn('[yoGBA] Save conversion compatibility flags:', result.warnings);
                if (result.persistenceError) showStatus('已载入存档；本地保存失败：' + result.persistenceError.message, true);
                else showStatus('已载入存档：' + file.name + (result.warnings ? '（已进行兼容转换）' : ''));
            }
        } catch (error) { showStatus('导入失败：' + error.message, true); }
        finally {
            importingSave = false;
            if (!paused && !overlayPausedCore) { resetFps(); core.resume(); }
            start.disabled = false;
            enableActions(true);
            syncOverlayPause();
            canvas.focus();
        }
    });
});

// Like the Android pad, each pointer captures its first key group. A single
// pointer can slide within that group, but never generates diagonal inputs.
function touchGroup(key) {
    if (key === "a" || key === "b" || key === "l" || key === "r") return "action";
    return key === "select" || key === "start" ? "system" : "direction";
}

function touchControlAt(target) {
    const button = target?.closest("[data-control]");
    return button && touchPad.contains(button) ? button.dataset.control : null;
}

function touchSystemKeyAt(event) {
    const { clientX: x, clientY: y } = event;
    let key = null, nearest = Infinity;
    for (const button of touchSystemKeys) {
        const margin = Number(button.dataset.touchYMargin);
        if (!(margin > 0)) continue;
        const rect = button.getBoundingClientRect();
        if (x < rect.left || x >= rect.right) continue;
        const distance = Math.max(rect.top - y, y - rect.bottom, 0);
        if (distance <= margin && distance < nearest) {
            key = button.dataset.control;
            nearest = distance;
        }
    }
    return key;
}

function dpadDirectionAt(event, rect = touchDpad.getBoundingClientRect()) {
    if (!rect.width || !rect.height) return null;
    const dx = event.clientX - (rect.left + rect.width * .5);
    const dy = event.clientY - (rect.top + rect.height * .5);
    const x = Math.abs(dx);
    const y = Math.abs(dy);
    // Android's default sensitivity leaves a small central dead zone. Once
    // captured, the same angle continues outside the pad, with one direction.
    if (x < rect.width / 12 && y < rect.height / 12) return null;
    return x > y ? (dx < 0 ? "left" : "right") : (dy < 0 ? "up" : "down");
}

function touchHitAt(event, target, control = touchControlAt(target)) {
    if (control) {
        const group = touchGroup(control);
        return { group, key: event.pointerType === "touch" && group === "direction" ? dpadDirectionAt(event) : control };
    }
    if (event.pointerType !== "touch" || target?.closest(TOUCH_UI)) return null;
    const systemKey = touchSystemKeyAt(event);
    if (systemKey) return { group: "system", key: systemKey };

    const { clientX: x, clientY: y } = event;
    let hit = null, nearest = TOUCH_MARGIN ** 2;
    for (const button of [touchDpad, ...touchActionKeys]) {
        const rect = button.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        const dx = Math.max(rect.left - x, x - rect.right, 0);
        const dy = Math.max(rect.top - y, y - rect.bottom, 0);
        const distance = dx * dx + dy * dy;
        if (distance > nearest || (hit && distance === nearest)) continue;
        nearest = distance;
        hit = button === touchDpad ? { group: "direction", key: dpadDirectionAt(event, rect) }
            : { group: "action", key: button.dataset.control };
    }
    return hit;
}

function acceptsTouchInput() {
    return instance && !paused && !overlayPausedCore && !saveDialog.open &&
        document.body.classList.contains("controls-touch");
}

function clearTouchPointer(id) {
    if (!touchContacts.delete(id)) return;
    setSource("touch:" + id, null);
    if (touchPad.hasPointerCapture(id)) touchPad.releasePointerCapture(id);
}

function clearTouchPointers() {
    for (const id of touchContacts.keys()) clearTouchPointer(id);
}

function touchMove(event) {
    const contact = touchContacts.get(event.pointerId);
    if (!contact) return;
    if (!acceptsTouchInput()) {
        clearTouchPointer(event.pointerId);
        return;
    }
    if (event.pointerType === "touch" && contact.group === "direction") {
        setSource("touch:" + event.pointerId, dpadDirectionAt(event));
        return;
    }
    const hit = touchHitAt(event, document.elementFromPoint(event.clientX, event.clientY));
    if (hit && !contact.group) contact.group = hit.group;
    setSource("touch:" + event.pointerId, hit && contact.group === hit.group ? hit.key : null);
}

function insideTouchPad(x, y) {
    const rect = touchPad.getBoundingClientRect();
    return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
}

// Pointer Events drive the emulator, but must not leave native touch gestures
// active on the control surface. Real UI buttons keep their native clicks.
for (const type of ["touchstart", "touchmove", "touchend"]) {
    touchPad.closest(".player").addEventListener(type, event => {
        if (!event.cancelable || !(event.target instanceof Element)) return;
        if (touchControlAt(event.target)) {
            event.preventDefault();
            return;
        }
        if (!acceptsTouchInput() || event.target.closest(TOUCH_UI)) return;
        if ([...event.changedTouches].some(touch => insideTouchPad(touch.clientX, touch.clientY))) event.preventDefault();
    }, { capture: true, passive: false });
}

// Leave the menu, file chooser and toolbar on their normal click path.
document.addEventListener("pointerdown", event => {
    if (!acceptsTouchInput() || event.button !== 0) return;
    const control = touchControlAt(event.target);
    if (!control) {
        if (event.pointerType !== "touch" || event.target.closest(TOUCH_UI)) return;
        if (!insideTouchPad(event.clientX, event.clientY)) return;
    }
    event.preventDefault();
    touchPad.setPointerCapture(event.pointerId);
    const hit = touchHitAt(event, event.target, control);
    touchContacts.set(event.pointerId, { group: hit?.group ?? null });
    if (hit?.key) setSource("touch:" + event.pointerId, hit.key);
});
touchPad.addEventListener("pointermove", touchMove);
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    touchPad.addEventListener(type, event => {
        if (event.target === touchPad) clearTouchPointer(event.pointerId);
    });
}
matchMedia("(orientation: landscape)").addEventListener("change", clearTouchPointers);

// Android GamepadsManager swaps physical A/B, while GBA L/R are shoulder keys.
// Avoid running the reference SDK's separate gamepad poller at the same time.
function startGamepadPolling() {
    cancelAnimationFrame(gamepadRaf);
    function poll() {
        if (!instance) return;
        const pad = navigator.getGamepads?.()[0];
        const keys = new Set();
        if (pad?.connected && !paused && !overlayPausedCore && !saveDialog.open) {
            const pressed = (index) => !!pad.buttons[index]?.pressed;
            const axis = (index) => pad.axes[index] ?? 0;
            if (pressed(0)) keys.add("b");
            if (pressed(1)) keys.add("a");
            if (pressed(4)) keys.add("l");
            if (pressed(5)) keys.add("r");
            if (pressed(8)) keys.add("select");
            if (pressed(9)) keys.add("start");
            if (pressed(12) || axis(1) < -0.4) keys.add("up");
            if (pressed(13) || axis(1) > 0.4) keys.add("down");
            if (pressed(14) || axis(0) < -0.4) keys.add("left");
            if (pressed(15) || axis(0) > 0.4) keys.add("right");
        }
        for (const name of CORE_ACTIONS) {
            setSource("pad:" + name, keys.has(name) ? name : null);
        }
        gamepadRaf = requestAnimationFrame(poll);
    }
    gamepadRaf = requestAnimationFrame(poll);
}

// Key mapping editor follows the Android app's editable default profile.
$("key-settings").addEventListener("click", () => {
    releaseSources();
    keyPrompt.textContent = "";
    waitingForKey = null;
    keyDialog.showModal();
    syncOverlayPause();
});

keyGrid.addEventListener("click", (event) => {
    const button = event.target.closest("[data-map]");
    if (!button) return;
    waitingForKey = button.dataset.map;
    for (const item of keyGrid.querySelectorAll("[data-map]")) {
        item.classList.toggle("listening", item === button);
    }
    keyPrompt.textContent = "请按下要绑定到「" + KEY_LABELS[waitingForKey] + "」的键（Esc 取消）";
});

window.addEventListener("keydown", (event) => {
    const target = event.target;
    if (target === loadGameButton || target === fullscreenLoadGame || (target === start && !instance)) return;
    if (target instanceof Node && (speedControl.contains(target) || loadSourceMenu.contains(target) || loadLinkDialog.contains(target))) return;
    // Cancel browser scrolling on every press, including key-repeat events.
    // Leave propagation intact so the core still receives directional input.
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.code)) {
        event.preventDefault();
    }
    if (waitingForKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.repeat) return;
        if (event.code !== "Escape") {
            const existing = Object.keys(bindings).find((name) => bindings[name] === event.code && name !== waitingForKey);
            if (existing) bindings[existing] = bindings[waitingForKey];
            bindings[waitingForKey] = event.code;
            applyBindings();
        }
        waitingForKey = null;
        keyGrid.querySelectorAll(".listening").forEach((item) => item.classList.remove("listening"));
        keyPrompt.textContent = "";
    }
}, true);

$("key-defaults").addEventListener("click", () => {
    bindings = { ...DEFAULT_KEYS };
    waitingForKey = null;
    keyGrid.querySelectorAll(".listening").forEach((item) => item.classList.remove("listening"));
    keyPrompt.textContent = "已恢复默认键位";
    applyBindings();
});
for (const id of ["key-close", "key-close-icon"]) $(id).addEventListener("click", () => keyDialog.close());
keyDialog.addEventListener("close", () => {
    syncOverlayPause();
    waitingForKey = null;
    keyGrid.querySelectorAll(".listening").forEach((item) => item.classList.remove("listening"));
});
window.addEventListener("blur", releaseSources);
document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
        releaseSources();
        void saveAutomatic();
    } else {
        resetFps();
    }
});
applyBindings();
showIdleScreen();
