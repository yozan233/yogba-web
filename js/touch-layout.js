const STORAGE_KEY = "yogba-touch-layout";
const VERSION = 4;
const MIN_SCALE = .65;
const MAX_SCALE = 2;
const GRID_STEP = 24;
const SNAP_STEP = GRID_STEP / 2;

// Android's edge/center anchors and logical units; split the two paired buttons
// within their original group rectangles, keeping their independent hit targets.
const DEFAULTS = {
    portrait: {
        dpad: ["left", "bottom", 20, 25, 130, 130],
        b: ["right", "bottom", 104, 45, 42, 42],
        a: ["right", "bottom", 15, 45, 42, 42],
        select: ["right", "bottom", 90, 137, 64, 16],
        start: ["right", "bottom", 10, 137, 64, 16],
        l: ["left", "bottom", 15, 220, 66, 35],
        r: ["right", "bottom", 15, 220, 66, 35],
        menu: ["center", "bottom", 0, 228, 48, 35],
    },
    landscape: {
        dpad: ["left", "bottom", 20, 25, 160, 160],
        b: ["right", "bottom", 124, 25, 51, 51],
        a: ["right", "bottom", 15, 25, 51, 51],
        select: ["center", "bottom", -38, 25, 64, 16],
        start: ["center", "bottom", 38, 25, 64, 16],
        l: ["left", "top", 15, 15, 80, 42],
        r: ["right", "top", 15, 15, 80, 42],
        menu: ["right", "center", 15, -40, 48, 40],
    },
};
const DESKTOP_LANDSCAPE_POSITIONS = {
    dpad: ["left", "bottom", .5, 3],
    l: ["left", "top", 1, 1],
    r: ["right", "top", 1, 1],
    menu: ["right", "center", 1, 0],
    select: ["center", "bottom", -2.5, 1],
    start: ["center", "bottom", 2.5, 1],
    b: ["right", "bottom", 5, 2],
    a: ["right", "bottom", 2, 5],
};
const DESKTOP_PORTRAIT_POSITIONS = {
    b: ["right", "bottom", 4, 2],
    a: ["right", "bottom", 2, 4],
    select: ["right", "bottom", 4, 7],
    start: ["right", "bottom", .5, 7],
    r: ["right", "center", .5, 6],
};
const MOBILE_PORTRAIT_POSITIONS = {
    dpad: ["left", "bottom", .5, 1],
    b: ["right", "bottom", 3, 2],
    a: ["right", "bottom", .5, 2],
    select: ["right", "bottom", 1, 7.5],
    start: ["right", "bottom", 1, 6],
    l: ["left", "bottom", .5, 9],
    r: ["right", "bottom", .5, 9],
    menu: ["center", "bottom", 0, 9],
};
const MOBILE_LANDSCAPE_POSITIONS = {
    b: ["right", "bottom", 5, 0],
    a: ["right", "center", 2, 1.5],
    select: ["center", "bottom", -1.6098, .5],
    start: ["center", "bottom", 1.6098, .5],
    dpad: ["left", "bottom", .5, 0],
    l: ["left", "top", .5, 0],
    r: ["right", "top", .5, 0],
};
const MOBILE_LANDSCAPE_FULLSCREEN_POSITIONS = {
    dpad: ["left", "bottom", .5, 1],
    b: ["right", "bottom", 3.5, 0],
    select: ["center", "bottom", 6, 2],
    start: ["center", "bottom", 6, .5],
    a: ["right", "center", .5, 2.5],
    menu: ["right", "center", 1, -2],
};
const LABELS = { dpad: "方向键", a: "A", b: "B", select: "SELECT", start: "START", l: "L", r: "R", menu: "菜单" };

const clamp = (v, low, high) => Math.min(high, Math.max(low, v));
const profileKey = (name, desktop) => (desktop ? "desktop" : "mobile") + (name === "landscape" ? "Landscape" : "Portrait");
const empty = () => ({ desktopPortrait: {}, desktopLandscape: {}, mobilePortrait: {}, mobileLandscape: {}, mobileLandscapeFullscreen: {} });

function readLayout() {
    const result = empty();
    try {
        const stored = JSON.parse(localStorage.getItem(STORAGE_KEY));
        const migrateCells = stored?.version === 2;
        const splitLandscape = migrateCells || stored?.version === 3;
        if (stored?.version !== VERSION && !splitLandscape) return result;
        for (const slot of Object.keys(result)) {
            const name = slot.includes("Landscape") ? "landscape" : "portrait";
            // The previous mobile landscape layout now belongs to fullscreen.
            if (splitLandscape && slot === "mobileLandscape") continue;
            const oldSlot = splitLandscape && slot === "mobileLandscapeFullscreen" ? "mobileLandscape" : slot;
            const source = stored.layouts?.[oldSlot];
            for (const key of Object.keys(DEFAULTS[name])) {
                const entry = source?.[key];
                if (!entry) continue;
                const { x, y, scale } = entry;
                const dxCells = migrateCells && Number.isFinite(entry.dx) ? entry.dx / GRID_STEP : entry.dxCells;
                const dyCells = migrateCells && Number.isFinite(entry.dy) ? entry.dy / GRID_STEP : entry.dyCells;
                if (!["left", "center", "right"].includes(x) || !["top", "center", "bottom"].includes(y) ||
                    ![dxCells, dyCells, scale].every(Number.isFinite)) continue;
                result[slot][key] = { x, y, dxCells, dyCells, scale: clamp(scale, MIN_SCALE, MAX_SCALE) };
            }
        }
        if (splitLandscape) localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: VERSION, layouts: result }));
    } catch { /* use what was read, or defaults if storage is unavailable */ }
    return result;
}

function bounds(surface, desktop) {
    const style = getComputedStyle(surface);
    const left = parseFloat(style.paddingLeft);
    const top = parseFloat(style.paddingTop);
    const width = surface.clientWidth - left - parseFloat(style.paddingRight);
    const height = surface.clientHeight - top - parseFloat(style.paddingBottom);
    if (width <= 0 || height <= 0) return null;
    const unit = Math.min(1, width / 340, height / 305);
    const step = SNAP_STEP * unit;
    const pair = 2 * GRID_STEP * unit;
    const gridWidth = Math.floor((width + 1e-6) / pair) * pair;
    const gridHeight = Math.floor((height + 1e-6) / pair) * pair;
    return { left: left + (width - gridWidth) / 2, top: top + (height - gridHeight) / 2, width: gridWidth, height: gridHeight, unit, step, desktop };
}

function profile(name, key, overrides, desktop, fullscreen) {
    if (overrides[key]) return overrides[key];
    const positions = desktop ? (name === "landscape" ? DESKTOP_LANDSCAPE_POSITIONS : DESKTOP_PORTRAIT_POSITIONS)
        : name === "portrait" ? MOBILE_PORTRAIT_POSITIONS
        : fullscreen ? MOBILE_LANDSCAPE_FULLSCREEN_POSITIONS : MOBILE_LANDSCAPE_POSITIONS;
    if (positions[key]) {
        const [x, y, dxCells, dyCells] = positions[key];
        return { x, y, dxCells, dyCells, scale: 1 };
    }
    const [x, y, dx, dy] = DEFAULTS[name][key];
    return { x, y, dxCells: dx / GRID_STEP, dyCells: dy / GRID_STEP, scale: 1 };
}

function defaultCells(name, key, desktop) {
    const desktopSystemKey = desktop && name === "landscape" && (key === "select" || key === "start");
    const [w, h] = desktopSystemKey ? [51, 25] : DEFAULTS[name][key].slice(4);
    return [Math.round((w + 8) / SNAP_STEP), Math.round((h + 8) / SNAP_STEP)];
}

function size(name, key, box, scale) {
    const [w, h] = defaultCells(name, key, box.desktop);
    const { step } = box;
    const fit = Math.min(scale, box.width / (w * step), box.height / (h * step));
    // Keep the content scale, but give both sides of a button the same phase
    // on the visible grid when the outline is moved by half a cell.
    const span = key === "dpad" ? 1 : GRID_STEP / SNAP_STEP;
    const extent = (cells, limit) => Math.min(
        Math.ceil(Math.max(1, Math.round(cells * fit)) / span),
        Math.floor((limit / step + 1e-6) / span),
    ) * span * step;
    return { w: extent(w, box.width), h: extent(h, box.height), unit: box.unit * fit };
}

function stepScale(name, key, box, scale, direction) {
    const cells = Math.max(...defaultCells(name, key, box.desktop));
    const min = Math.ceil(cells * MIN_SCALE);
    const max = Math.floor(cells * MAX_SCALE);
    const current = size(name, key, box, scale);
    for (let next = Math.round(scale * cells) + direction; next >= min && next <= max; next += direction) {
        const candidate = size(name, key, box, next / cells);
        if (candidate.w !== current.w || candidate.h !== current.h) return next / cells;
    }
    return scale;
}

function fromAnchor(anchor, offset, space, length) {
    if (anchor === "center") return (space - length) / 2 + offset;
    return anchor === "right" || anchor === "bottom" ? space - length - offset : offset;
}

function rect(name, key, box, entry) {
    const dimensions = size(name, key, box, entry.scale);
    const { w, h } = dimensions;
    const cell = GRID_STEP * box.unit;
    return {
        ...dimensions,
        left: clamp(fromAnchor(entry.x, entry.dxCells * cell, box.width, w), 0, box.width - w),
        top: clamp(fromAnchor(entry.y, entry.dyCells * cell, box.height, h), 0, box.height - h),
    };
}

function toAnchor(position, length, space, start, end, cell) {
    let best = [start, position];
    for (const candidate of [["center", position + length / 2 - space / 2], [end, space - position - length]]) {
        if (Math.abs(candidate[1]) < Math.abs(best[1])) best = candidate;
    }
    return [best[0], Math.round(best[1] / cell * 10000) / 10000];
}

function savePosition(box, dimensions, left, top, scale) {
    const { w, h } = dimensions;
    const cell = GRID_STEP * box.unit;
    const [x, dxCells] = toAnchor(clamp(left, 0, box.width - w), w, box.width, "left", "right", cell);
    const [y, dyCells] = toAnchor(clamp(top, 0, box.height - h), h, box.height, "top", "bottom", cell);
    return { x, y, dxCells, dyCells, scale };
}

function adaptiveDefaults(name, box, fullscreen) {
    const order = ["dpad", "l", "r", "a", "b", "select", "start", "menu"];
    const placed = [];
    const result = {};
    const cell = GRID_STEP * box.unit;
    // Compress the space between the lower rows on short phones; keep the
    // preferred real-device spacing on taller ones. All rows share a bottom anchor.
    const compactRows = !box.desktop && name === "portrait" && box.height / cell < 26 - 1e-6;
    const crowdedRows = ["start", "select", "l", "r", "menu"];
    const overlaps = (a, b) => a.left + a.w > b.left + .01 && a.left < b.left + b.w - .01 &&
        a.top + a.h > b.top + .01 && a.top < b.top + b.h - .01;
    const fits = candidate => !placed.some(other => overlaps(candidate, other));
    for (const key of order) {
        const preferred = profile(name, key, {}, box.desktop, fullscreen);
        if (compactRows && crowdedRows.includes(key)) preferred.dyCells -= .5;
        const original = rect(name, key, box, preferred);
        if (fits(original)) {
            placed.push(original);
            result[key] = preferred;
            continue;
        }
        // Keep the main keys close to their templates. Move B toward the
        // center and the menu upward first in the common tight layouts.
        let match = null;
        let scale = 1;
        const directions = key === "menu" ? [[0, -1], [-1, 0], [0, 1], [1, 0]]
            : key === "b" && name === "landscape" ? [[-1, 0], [0, -1], [0, 1], [1, 0]]
            : [[0, -1], [0, 1], [-1, 0], [1, 0]];
        for (const trial of [1, .875, .75, MIN_SCALE]) {
            const base = rect(name, key, box, { ...preferred, scale: trial });
            for (let distance = 0; distance <= 12 && !match; distance++) {
                const offsets = directions.map(([dx, dy]) => [dx * distance, dy * distance]);
                for (let dx = -distance + 1; dx < distance; dx++) {
                    const dy = distance - Math.abs(dx);
                    if (dx !== 0) offsets.push([dx, -dy], [dx, dy]);
                }
                for (const [dx, dy] of offsets) {
                    const left = clamp(base.left + dx * box.step, 0, box.width - base.w);
                    const top = clamp(base.top + dy * box.step, 0, box.height - base.h);
                    const candidate = { ...base, left, top };
                    if (!fits(candidate)) continue;
                    match = candidate;
                    scale = trial;
                    break;
                }
            }
            if (match) break;
        }
        placed.push(match ?? original);
        result[key] = match ? savePosition(box, match, match.left, match.top, scale) : preferred;
    }
    return result;
}

function horizontalProjection(box, width, extraWidth) {
    const travel = box.width - width;
    return travel > 0 ? (travel + extraWidth) / travel : 1;
}

function snapEdge(position, travel, step) {
    return clamp(Math.round(position / step) * step, 0, Math.max(0, travel));
}

function displayRect(p, box, extraWidth, snap) {
    const projection = horizontalProjection(box, p.w, extraWidth);
    const left = p.left * projection;
    return {
        ...p, projection,
        left: snap ? snapEdge(left, box.width + extraWidth - p.w, box.step) : left,
        top: snap ? snapEdge(p.top, box.height - p.h, box.step) : p.top,
    };
}

function placeBox(element, left, top, width, height) {
    Object.assign(element.style, { left: left + "px", top: top + "px", width: width + "px", height: height + "px" });
}

function place(elements, name, box, layout, getProfile, editor) {
    for (const [key, element] of elements) {
        const p = displayRect(rect(name, key, box, getProfile(name, key, layout)), box, editor?.extra ?? 0, Boolean(editor?.snap && editor.freeKey !== key));
        const inset = 4 * box.unit;
        const left = box.left + p.left, top = box.top + p.top;
        placeBox(element, left + inset, top + inset, p.w - 2 * inset, p.h - 2 * inset);
        element.style.setProperty("--key-unit", p.unit + "px");
        if (!editor && (key === "select" || key === "start")) {
            // Extend one-cell system keys in play only, not the editor outline.
            element.dataset.touchYMargin = p.h <= GRID_STEP * box.unit + 1e-6 ? box.step + inset : 0;
        }
        if (key === editor?.selected) placeBox(editor.selection, left, top, p.w, p.h);
    }
}

const keys = surface => new Map([...surface.querySelectorAll("[data-layout-key]")].map(node => [node.dataset.layoutKey, node]));

export function createTouchLayout({ pad, dialog, canvas, onOpen, onClose, hasGame }) {
    const landscape = matchMedia("(orientation: landscape)");
    const root = document.documentElement;
    const desktop = () => !root.classList.contains("compact-layout");
    const touchLandscape = () => landscape.matches && root.classList.contains("touch-device");
    const mobileLandscapeFullscreen = name => !desktop() && name === "landscape" &&
        Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    const slotFor = (name = orientation()) => mobileLandscapeFullscreen(name) ? "mobileLandscapeFullscreen"
        : profileKey(name, desktop());
    let baseProfiles = {}, baseSignature = "";
    const getProfile = (name, key, layout) => layout[slotFor(name)][key] ?? baseProfiles[key] ??
        profile(name, key, {}, desktop(), mobileLandscapeFullscreen(name));
    const orientation = () => landscape.matches ? "landscape" : "portrait";
    const screen = canvas.parentElement;
    const host = dialog.querySelector(".touch-editor-preview");
    const stage = dialog.querySelector(".touch-editor-stage");
    const frame = dialog.querySelector(".touch-editor-frame");
    const grid = dialog.querySelector(".touch-editor-grid");
    const selection = dialog.querySelector(".touch-editor-selection");
    const picture = dialog.querySelector("canvas");
    const idle = dialog.querySelector(".touch-editor-idle");
    const badge = screen.querySelector("#idle-badge");
    const tools = dialog.querySelector(".touch-editor-tools");
    const actions = dialog.querySelector(".touch-editor-actions");
    const discard = dialog.querySelector(".touch-editor-discard");
    const label = dialog.querySelector("[data-touch-selection]");
    const message = dialog.querySelector("[data-touch-message]");
    const mode = dialog.querySelector("[data-touch-orientation]");
    const grow = dialog.querySelector("[data-touch-grow]");
    const shrink = dialog.querySelector("[data-touch-shrink]");
    const defaultSize = dialog.querySelector("[data-touch-default]");
    const liveKeys = keys(pad);
    const preview = pad.cloneNode(true);
    preview.removeAttribute("id");
    preview.removeAttribute("data-pad");
    preview.classList.add("touch-editor-pad");
    for (const node of preview.querySelectorAll("button")) {
        for (const attr of ["id", "aria-haspopup", "aria-controls", "aria-expanded"]) node.removeAttribute(attr);
        node.classList.remove("pressed");
        node.tabIndex = -1;
    }
    stage.append(preview);
    const previewKeys = keys(preview);
    for (const [key, node] of previewKeys) {
        node.tabIndex = 0;
        if (key === "dpad") {
            node.setAttribute("role", "button");
            for (const child of node.querySelectorAll("button")) child.setAttribute("aria-hidden", "true");
        }
    }
    let saved = readLayout();
    let draft = null;
    let selected = null;
    let drag = null;
    let metrics = null;
    let visualScale = 1;
    let previewExtraWidth = 0;
    let previewBox = null;
    let lastSlot = slotFor();

    const changed = () => JSON.stringify(draft) !== JSON.stringify(saved);
    function refreshTools() {
        const name = orientation();
        const scale = selected ? getProfile(name, selected, draft).scale : 1;
        label.textContent = selected ? LABELS[selected] : "点选或拖动按键";
        mode.textContent = (desktop() ? "大屏" : "小屏") + (name === "landscape" ? "横屏布局" : "竖屏布局") +
            (!desktop() && name === "landscape" ? (mobileLandscapeFullscreen(name) ? "（全屏）" : "（窗口）") : "");
        grow.disabled = !selected || stepScale(name, selected, metrics, scale, 1) === scale;
        shrink.disabled = !selected || stepScale(name, selected, metrics, scale, -1) === scale;
        selection.hidden = !selected;
        defaultSize.disabled = !selected || scale === (baseProfiles[selected]?.scale ?? 1);
        for (const [key, node] of previewKeys) {
            node.classList.toggle("touch-selected", key === selected);
            node.setAttribute("aria-pressed", String(key === selected));
        }
    }

    function render() {
        const name = orientation();
        const slot = slotFor(name);
        if (slot !== lastSlot) {
            lastSlot = slot;
            drag = null;
        }
        const box = bounds(pad, desktop());
        if (!box) return;
        const signature = [slot, box.width, box.height, box.unit].join();
        if (signature !== baseSignature) {
            baseProfiles = adaptiveDefaults(name, box, mobileLandscapeFullscreen(name));
            baseSignature = signature;
        }
        place(liveKeys, name, box, saved, getProfile);
        pad.dataset.layoutReady = "";
        if (!dialog.open || !draft) return;
        const area = pad.getBoundingClientRect();
        const viewport = canvas.getBoundingClientRect();
        visualScale = Math.min(1, host.clientWidth / area.width, host.clientHeight / area.height);
        if (visualScale <= 0) return;
        // Keep keys and the game image proportional, but use the full preview
        // width on phones when the toolbar reduces the available height.
        const exactPreview = mobileLandscapeFullscreen(name);
        // Fullscreen shows the whole live viewport at one scale, so buttons
        // keep their exact positions relative to the game image.
        previewExtraWidth = touchLandscape() && !exactPreview ? Math.max(0, host.clientWidth / visualScale - area.width) : 0;
        stage.style.width = area.width + previewExtraWidth + "px";
        stage.style.height = area.height + "px";
        stage.style.transform = "translate(-50%, -50%) scale(" + visualScale + ")";
        frame.style.left = viewport.left - area.left + previewExtraWidth / 2 + "px";
        frame.style.top = viewport.top - area.top + "px";
        frame.style.width = viewport.width + "px";
        frame.style.height = viewport.height + "px";
        const position = getComputedStyle(canvas).objectPosition;
        picture.style.objectPosition = position;
        idle.classList.toggle("touch-editor-idle-top", ["0%", "top"].includes(position.split(" ")[1]));
        metrics = box;
        const cell = GRID_STEP * box.unit;
        const pair = 2 * cell;
        const gridExtra = Math.floor((previewExtraWidth + 1e-6) / pair) * pair;
        previewBox = { ...box, left: box.left + (previewExtraWidth - gridExtra) / 2, extra: gridExtra, snap: !exactPreview };
        placeBox(grid, previewBox.left, box.top, box.width + gridExtra, box.height);
        grid.style.setProperty("--touch-grid-step", cell + "px");
        const layout = drag?.position ? { ...draft, [slot]: { ...draft[slot], [drag.key]: drag.position } } : draft;
        place(previewKeys, name, previewBox, layout, getProfile, { extra: gridExtra, snap: previewBox.snap, selected, selection, freeKey: drag?.position ? drag.key : null });
        refreshTools();
    }

    function capture() {
        const game = hasGame();
        picture.hidden = !game;
        idle.hidden = game;
        if (!game) {
            if (badge.src) idle.querySelector("img").src = badge.src;
            return;
        }
        picture.width = canvas.width;
        picture.height = canvas.height;
        picture.getContext("2d").drawImage(canvas, 0, 0);
    }

    function open() {
        if (dialog.open) return;
        draft = structuredClone(saved);
        selected = drag = metrics = null;
        message.textContent = "";
        discard.hidden = true;
        tools.hidden = actions.hidden = false;
        dialog.showModal();
        onOpen();
        capture();
        render();
    }

    function cancel() {
        if (!changed()) {
            dialog.close();
            return;
        }
        drag = null;
        tools.hidden = actions.hidden = true;
        discard.hidden = false;
        preview.inert = true;
        discard.querySelector("button").focus();
    }

    function save() {
        try {
            if (changed()) localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: VERSION, layouts: draft }));
        } catch {
            message.textContent = "无法保存布局，请检查浏览器的本地存储设置。";
            return;
        }
        saved = draft;
        dialog.close();
    }

    function resizeKey(delta) {
        if (!selected || !metrics) return;
        const name = orientation();
        const current = getProfile(name, selected, draft);
        const scale = delta ? stepScale(name, selected, metrics, current.scale, delta) : (baseProfiles[selected]?.scale ?? 1);
        if (scale === current.scale) return;
        const extra = previewBox.extra;
        const old = displayRect(rect(name, selected, metrics, current), metrics, extra, previewBox.snap);
        const next = size(name, selected, metrics, scale);
        const left = snapEdge(old.left + (old.w - next.w) / 2, metrics.width + extra - next.w, metrics.step);
        const top = snapEdge(old.top + (old.h - next.h) / 2, metrics.height - next.h, metrics.step);
        draft[slotFor(name)][selected] = savePosition(metrics, next, left / horizontalProjection(metrics, next.w, extra), top, scale);
        render();
    }

    preview.addEventListener("pointerdown", event => {
        if (drag || preview.inert || !metrics || event.button !== 0) return;
        const node = event.target.closest("[data-layout-key]");
        if (!node) return;
        event.preventDefault();
        const name = orientation();
        selected = node.dataset.layoutKey;
        const entry = getProfile(name, selected, draft);
        drag = { id: event.pointerId, name, slot: slotFor(name), key: selected, x: event.clientX, y: event.clientY, scale: entry.scale,
            initial: displayRect(rect(name, selected, metrics, entry), metrics, previewBox.extra, previewBox.snap) };
        node.setPointerCapture(event.pointerId);
        render();
    });

    function updateDrag(event, snap) {
        if (!metrics || slotFor() !== drag.slot) return null;
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 3) return null;
        drag.moved = true;
        const dimensions = size(drag.name, drag.key, metrics, drag.scale);
        const extra = previewBox.extra;
        let left = drag.initial.left + dx / visualScale;
        let top = drag.initial.top + dy / visualScale;
        if (snap) {
            left = snapEdge(left, metrics.width + extra - dimensions.w, metrics.step);
            top = snapEdge(top, metrics.height - dimensions.h, metrics.step);
        }
        return savePosition(metrics, dimensions, left / horizontalProjection(metrics, dimensions.w, extra), top, drag.scale);
    }

    preview.addEventListener("pointermove", event => {
        if (drag?.id !== event.pointerId) return;
        drag.position = updateDrag(event, false);
        render();
    });
    preview.addEventListener("pointerup", event => {
        if (drag?.id !== event.pointerId) return;
        const position = updateDrag(event, true);
        if (position) draft[drag.slot][drag.key] = position;
        drag = null;
        render();
    });
    for (const type of ["pointercancel", "lostpointercapture"]) {
        preview.addEventListener(type, event => {
            if (drag?.id !== event.pointerId) return;
            drag = null;
            render();
        });
    }
    preview.addEventListener("focusin", event => {
        const key = event.target.dataset.layoutKey;
        if (!key) return;
        selected = key;
        render();
    });

    grow.addEventListener("click", () => resizeKey(1));
    shrink.addEventListener("click", () => resizeKey(-1));
    defaultSize.addEventListener("click", () => resizeKey(0));
    dialog.querySelector("[data-touch-reset]").addEventListener("click", () => {
        draft[slotFor()] = {};
        render();
    });
    dialog.querySelector("[data-touch-save]").addEventListener("click", save);
    dialog.querySelector("[data-touch-cancel]").addEventListener("click", cancel);
    dialog.querySelector("[data-touch-discard]").addEventListener("click", () => dialog.close());
    function keepEditing() {
        discard.hidden = true;
        tools.hidden = actions.hidden = false;
        preview.inert = false;
        dialog.querySelector("[data-touch-cancel]").focus();
    }
    dialog.querySelector("[data-touch-back]").addEventListener("click", keepEditing);
    for (const type of ["keydown", "keyup", "pointerdown", "pointerup"]) {
        dialog.addEventListener(type, event => event.stopPropagation());
    }
    dialog.addEventListener("cancel", event => {
        event.preventDefault();
        if (discard.hidden) cancel();
        else keepEditing();
    });
    dialog.addEventListener("close", () => {
        if (dialog.open) return;
        selected = drag = metrics = draft = null;
        preview.inert = false;
        onClose();
        render();
    });
    const observer = new ResizeObserver(render);
    for (const element of [pad, screen, host]) observer.observe(element);
    landscape.addEventListener("change", render);
    new MutationObserver(render).observe(root, { attributes: true, attributeFilter: ["class"] });
    render();
    document.addEventListener("fullscreenchange", render);
    document.addEventListener("webkitfullscreenchange", render);
    return { open };
}
