import { AUTO_SLOT, MANUAL_SLOTS, MAX_FILE, decodeState, encodeState, saveDirectory, writeSave } from './save-files.js';

// One manager owns one ROM session; no operation reads mutable file inputs.
export function createSaveSlots({ core, canvas, path, gameName, dialog, notify, present }) {
    const grid = dialog.querySelector('[data-slots]');
    const entries = new Map();
    const urls = [];
    let queue = Promise.resolve();
    let disposed = false;
    let loading = true;
    let busy = 0;
    let initialReadError = null;
    const autoSlot = core.system === 'gb' ? 0 : AUTO_SLOT;
    const firstManual = core.system === 'gb' ? 1 : 0;
    const filename = (slot) => `${gameName}.ss${slot}`;
    const enqueue = (operation) => {
        ++busy;
        const next = queue.then(async () => {
            try { return await operation(); }
            finally { --busy; if (!disposed) render(); }
        });
        queue = next.catch(() => {});
        return next;
    };
    const report = (error) => notify('存档操作失败：' + error.message, true);
    const read = async () => {
        entries.clear();
        let dir;
        try { dir = await saveDirectory(path, false); }
        catch (error) { if (error.name === 'NotFoundError') return; throw error; }
        for (let slot = 0; slot <= Math.max(autoSlot, MANUAL_SLOTS - 1); ++slot) {
            try {
                const file = await (await dir.getFileHandle(filename(slot))).getFile();
                if (file.size > MAX_FILE) { entries.set(slot, { invalid: true, savedAt: file.lastModified }); continue; }
                const bytes = new Uint8Array(await file.arrayBuffer());
                try {
                    const decoded = await decodeState(bytes, core.system);
                    entries.set(slot, { bytes, ...decoded, savedAt: decoded.savedAt ?? file.lastModified });
                } catch {
                    entries.set(slot, { bytes, savedAt: file.lastModified, invalid: true });
                }
            } catch (error) { if (error.name !== 'NotFoundError') throw error; }
        }
    };
    const ready = read().catch((error) => { initialReadError = error; report(error); })
        .finally(() => { loading = false; if (!disposed) render(); });

    // Capture before the first await: screenshot and machine/battery state share a frame.
    const capture = () => {
        const state = core.saveState();
        const image = core.snapshot();
        const savedAt = Date.now();
        return image.then(async (preview) => ({ bytes: await encodeState(state, preview, savedAt, core.system), savedAt }));
    };
    const put = async (slot, record) => {
        const decoded = await decodeState(record.bytes, core.system);
        const dir = await saveDirectory(path);
        await writeSave(dir, filename(slot), record.bytes, record.savedAt);
        entries.set(slot, { ...record, ...decoded, savedAt: record.savedAt });
        if (!disposed) render();
    };
    const saveSlot = (slot) => {
        const captured = capture();
        // Attach immediately so compression failure cannot become unhandled while queued.
        const result = captured.then((value) => ({ value }), (error) => ({ error }));
        return enqueue(async () => {
            await ready;
            const record = await result;
            if (record.error) throw record.error;
            await put(slot, record.value);
        });
    };
    const load = async (record) => {
        // Decode the image before changing the live session.
        const image = record.preview ? await createImageBitmap(record.preview) : null;
        try {
            if (!core.loadState(record.state)) throw new Error('存档与当前游戏、BIOS 或核心状态不匹配');
            if (image && (core.system !== 'gb' || (image.width === 160 && image.height === 144))) {
                canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
                present?.();
            }
        } finally { image?.close(); }
        await core.persistSram();
    };

    function render() {
        urls.splice(0).forEach((url) => URL.revokeObjectURL(url));
        grid.replaceChildren();
        for (let slot = firstManual; slot < MANUAL_SLOTS; ++slot) {
            const entry = entries.get(slot);
            const slotName = slot === 0 ? '快速' : `存档槽位 ${slot}`;
            const card = document.createElement('article');
            card.className = 'save-slot';
            const title = document.createElement('strong');
            title.textContent = slotName;
            card.append(title);
            if (entry?.preview) {
                const image = document.createElement('img');
                image.src = URL.createObjectURL(entry.preview);
                urls.push(image.src);
                image.alt = '存档截图';
                card.append(image);
            } else {
                const empty = document.createElement('div');
                empty.className = 'save-preview-empty';
                empty.textContent = entry ? '预览不可用' : '<空>';
                card.append(empty);
            }
            const at = document.createElement('p');
            at.className = 'muted';
            at.textContent = entry ? (entry.invalid ? '文件损坏或格式不支持 · ' : '') + new Date(entry.savedAt).toLocaleString() : '';
            card.append(at);
            const actions = document.createElement('div');
            actions.className = 'buttons';
            const button = (label, action, disabled = false) => {
                const item = document.createElement('button');
                item.type = 'button'; item.textContent = label; item.disabled = loading || !!busy || disabled;
                item.addEventListener('click', () => {
                    for (const b of grid.querySelectorAll('button')) b.disabled = true;
                    void Promise.resolve().then(action).catch(report).finally(() => { if (!disposed) render(); });
                });
                actions.append(item);
            };
            button('保存', async () => {
                await saveSlot(slot);
                notify('已保存到' + slotName);
                dialog.close();
            });
            button('载入', async () => {
                await enqueue(() => load(entry));
                notify(slot === 0 ? '已载入快速存档' : `已载入存档${slot}`);
                dialog.close('loaded');
            }, !entry || entry.invalid);
            button('删除', () => enqueue(async () => {
                const dir = await saveDirectory(path, false);
                await dir.removeEntry(filename(slot));
                entries.delete(slot);
                notify('已删除' + slotName);
            }), !entry);
            card.append(actions);
            grid.append(card);
        }
    }

    return {
        async open() { await ready; render(); },
        captureAuto: () => saveSlot(autoSlot),
        restoreAuto: () => enqueue(async () => {
            await ready;
            if (initialReadError) throw initialReadError;
            const entry = entries.get(autoSlot);
            if (!entry) return false;
            if (entry.invalid) throw new Error('自动存档文件损坏或格式不支持');
            await load(entry);
            return true;
        }),
        async reload() { await enqueue(async () => { await read(); }); },
        async flush() { await queue; },
        async dispose() {
            await queue;
            disposed = true;
            urls.splice(0).forEach((url) => URL.revokeObjectURL(url));
        },
    };
}
