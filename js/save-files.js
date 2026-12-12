// mGBA state files: PNG preview + zlib gbAs and gbAx chunks.
export const MANUAL_SLOTS = 10;
export const AUTO_SLOT = 10;
const BASE = 0x61000;
const GB_BASE = 0x11800;
const MAX_STATE = 2 * 1024 * 1024;
export const MAX_FILE = 8 * 1024 * 1024;
const SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const fail = () => { throw new Error('即时存档损坏或格式不受支持'); };
const concat = (parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
};

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const bytes = new Uint8Array(data.length + 12);
    view(bytes).setUint32(0, data.length);
    bytes.set(new TextEncoder().encode(type), 4);
    bytes.set(data, 8);
    view(bytes).setUint32(bytes.length - 4, crc32(bytes.subarray(4, -4)));
    return bytes;
}

function pngChunks(bytes) {
    if (bytes.length > MAX_FILE || !SIGNATURE.every((b, i) => bytes[i] === b)) fail();
    const chunks = [];
    let position = 8;
    let idat = false;
    while (position + 12 <= bytes.length) {
        const size = view(bytes).getUint32(position);
        if (size > bytes.length - position - 12) fail();
        const end = position + size + 12;
        const type = String.fromCharCode(...bytes.subarray(position + 4, position + 8));
        if (view(bytes).getUint32(end - 4) !== crc32(bytes.subarray(position + 4, end - 4))) fail();
        const data = bytes.subarray(position + 8, end - 4);
        if (!chunks.length) {
            if (type !== 'IHDR' || size !== 13) fail();
            const w = view(data).getUint32(0), h = view(data).getUint32(4);
            if (!w || !h || w > 1024 || h > 1024) fail();
        } else if (type === 'IHDR') fail();
        if (type === 'IDAT') idat = true;
        if ((type === 'gbAs' || type === 'gbAx') && !idat) fail();
        chunks.push({ type, data, raw: bytes.subarray(position, end) });
        position = end;
        if (type === 'IEND') {
            if (size || !idat || position !== bytes.length) fail();
            return chunks;
        }
    }
    return fail();
}

async function transform(bytes, inflate, limit = MAX_STATE, format = 'deflate') {
    const Stream = inflate ? globalThis.DecompressionStream : globalThis.CompressionStream;
    if (!Stream) throw new Error('当前浏览器不支持存档压缩，请使用新版浏览器');
    const reader = new Blob([bytes]).stream().pipeThrough(new Stream(format)).getReader();
    const parts = [];
    let size = 0;
    try {
        for (;;) {
            const next = await reader.read();
            if (next.done) break;
            size += next.value.length;
            if (size > limit) fail();
            parts.push(next.value);
        }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return concat(parts);
}

function splitState(bytes, expectedSystem) {
    if (bytes.length < GB_BASE || bytes.length > MAX_STATE) fail();
    const v = view(bytes);
    const version = v.getUint32(0, true);
    const system = version >= 0x00400000 && version <= 0x00400003 ? 'gb' :
        version >= 0x01000000 && version <= 0x0100000b ? 'gba' : null;
    if (!system || (expectedSystem && system !== expectedSystem)) fail();
    let rawSize = system === 'gb' ? GB_BASE : BASE;
    if (system === 'gba' && bytes.length >= BASE + 8 && v.getUint32(BASE, true) === 0x31575245) {
        if (v.getUint32(BASE + 4, true) !== 0x80000) fail();
        rawSize += 8 + 0x40000;
    }
    if (bytes.length < rawSize) fail();
    const entries = new Map();
    const ranges = [];
    if (bytes.length > rawSize) {
        let pos = rawSize, dataStart = bytes.length, end = 0;
        while (pos + 16 <= dataStart) {
            const tag = v.getUint32(pos, true), length = v.getUint32(pos + 4, true);
            const offset = Number(v.getBigUint64(pos + 8, true));
            pos += 16;
            if (!tag) { if (length || offset) fail(); end = pos; break; }
            if (tag >= 0x104 || entries.has(tag) || !length || offset < pos ||
                !Number.isSafeInteger(offset) || offset + length > bytes.length) fail();
            for (const [start, stop] of ranges) if (offset < stop && start < offset + length) fail();
            ranges.push([offset, offset + length]);
            dataStart = Math.min(dataStart, offset);
            entries.set(tag, bytes.slice(offset, offset + length));
        }
        if (!end || end > dataStart) fail();
    }
    return { raw: bytes.slice(0, rawSize), entries, system };
}

function joinState(raw, entries) {
    if (!entries.size) return raw;
    const table = new Uint8Array((entries.size + 1) * 16);
    const v = view(table);
    let offset = raw.length + table.length, index = 0;
    for (const [tag, bytes] of entries) {
        v.setUint32(index, tag, true);
        v.setUint32(index + 4, bytes.length, true);
        v.setBigUint64(index + 8, BigInt(offset), true);
        index += 16;
        offset += bytes.length;
    }
    if (offset > MAX_STATE) fail();
    return concat([raw, table, ...entries.values()]);
}

// Mirror Android's raw/PNG normalization, including GoGBA's upper EWRAM bank.
export function prepareImportedState(bytes, goGba = false) {
    let { raw, entries, system } = splitState(bytes);
    if (system === 'gb') return joinState(raw, entries);
    if (goGba) {
        const type = raw[0x2e0];
        if (type === 4 || type === 5) {
            raw[0x2e2] &= ~0xd0;
            if ((raw[0x2b7] & 0x10) && !view(raw).getUint32(0x3f8, true)) {
                view(raw).setUint32(0x3f8, 0x31544247, true);
            }
        }
        const upper = entries.get(0x42);
        if (upper) {
            if (raw.length !== BASE || upper.length !== 0x40000) fail();
            const expanded = new Uint8Array(BASE + 8 + upper.length);
            expanded.set(raw);
            view(expanded).setUint32(BASE, 0x31575245, true);
            view(expanded).setUint32(BASE + 4, 0x80000, true);
            expanded.set(upper, BASE + 8);
            raw = expanded;
            entries.delete(0x42);
        }
    } else if (!entries.has(0x43)) {
        view(raw).setUint32(0, 0x01000007, true);
    }
    return joinState(raw, entries);
}

// The PC SaveState PNG reader expects 8-bit RGB, not the RGBA returned
// by canvas.toBlob() in some browsers. Save the GB preview in PC format.
async function pcScreenshot(screenshot) {
    const image = await createImageBitmap(screenshot);
    try {
        const { width, height } = image;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const rgba = ctx.getImageData(0, 0, width, height).data;
        const scanlines = new Uint8Array((width * 3 + 1) * height);
        for (let y = 0, source = 0, dest = 0; y < height; ++y) {
            ++dest; // PNG filter type 0
            for (let x = 0; x < width; ++x, source += 4) {
                scanlines[dest++] = rgba[source];
                scanlines[dest++] = rgba[source + 1];
                scanlines[dest++] = rgba[source + 2];
            }
        }
        const ihdr = new Uint8Array(13);
        view(ihdr).setUint32(0, width);
        view(ihdr).setUint32(4, height);
        ihdr[8] = 8;
        ihdr[9] = 2; // truecolor, no alpha
        return [chunk('IHDR', ihdr), chunk('IDAT', await transform(scanlines, false))];
    } finally { image.close(); }
}

export async function encodeState(state, screenshot, savedAt = Date.now(), expectedSystem) {
    if (!screenshot) throw new Error('无法生成存档截图');
    const { raw, entries, system } = splitState(state, expectedSystem);
    // Keep the GB core's version verbatim. Only Android-compatible GBA writes v7.
    if (system === 'gba') view(raw).setUint32(0, 0x01000007, true);
    const time = new Uint8Array(8);
    view(time).setBigUint64(0, BigInt(savedAt) * 1000n, true);
    entries.set(0x101, time);
    entries.set(0x102, new TextEncoder().encode('yoGBA Web\0'));
    // The PC PNG reader expects exactly stateSize bytes in gbAs and all
    // extended records as independent gbAx chunks.
    const payload = system === 'gb' ? raw : joinState(raw, entries);
    const stateChunk = chunk('gbAs', await transform(payload, false));
    const metadata = [];
    for (const tag of system === 'gb' ? entries.keys() : [0x101, 0x102]) {
        const data = entries.get(tag);
        const header = new Uint8Array(8);
        view(header).setUint32(0, tag, true);
        view(header).setUint32(4, data.length, true);
        metadata.push(chunk('gbAx', concat([header, await transform(data, false)])));
    }
    const image = system === 'gb' ? await pcScreenshot(screenshot) :
        pngChunks(new Uint8Array(await screenshot.arrayBuffer()))
            .filter((c) => !['gbAs', 'gbAx', 'gxAS', 'IEND'].includes(c.type)).map((c) => c.raw);
    return concat([SIGNATURE, ...image, stateChunk, ...metadata, chunk('IEND', new Uint8Array())]);
}

export async function decodeState(bytes, expectedSystem) {
    if (bytes.length > MAX_FILE) fail();
    if (expectedSystem === 'gb' && !SIGNATURE.every((b, i) => bytes[i] === b)) {
        const { raw, entries } = splitState(bytes, 'gb');
        return { state: joinState(raw, entries), preview: null, savedAt: timestamp(entries) };
    }
    const chunks = pngChunks(bytes);
    const states = chunks.filter((c) => c.type === 'gbAs');
    if (states.length !== 1) fail();
    const { raw, entries } = splitState(await transform(states[0].data, true), expectedSystem);
    const tags = new Set();
    let total = raw.length;
    for (const c of chunks.filter((c) => c.type === 'gbAx')) {
        if (c.data.length < 8) fail();
        const tag = view(c.data).getUint32(0, true), length = view(c.data).getUint32(4, true);
        if (!tag || tag >= 0x104 || tags.has(tag) || !length || length > MAX_STATE) fail();
        tags.add(tag);
        const data = await transform(c.data.subarray(8), true, length);
        if (data.length !== length || (total += length) > MAX_STATE) fail();
        // Android's outer timestamp is authoritative when present.
        if (entries.has(tag) && tag !== 0x101 && tag !== 0x102) {
            const old = entries.get(tag);
            if (old.length !== length || old.some((b, i) => b !== data[i])) fail();
        }
        entries.set(tag, data);
    }
    return { state: joinState(raw, entries), preview: new Blob([bytes], { type: 'image/png' }), savedAt: timestamp(entries) };
}

function timestamp(entries) {
    const data = entries.get(0x101);
    if (!data) return null;
    if (data.length !== 8) fail();
    const time = Number(view(data).getBigUint64(0, true) / 1000n);
    if (!Number.isSafeInteger(time) || time > 8640000000000000) fail();
    return time;
}

export async function saveDirectory(path, create = true) {
    if (!navigator.storage?.getDirectory) throw new Error('浏览器本地存储不可用，请导出存档备份');
    let dir = await navigator.storage.getDirectory();
    for (const part of path.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(part, { create });
    return dir;
}

export async function writeSave(dir, name, bytes, savedAt) {
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try { await writable.write(bytes); await writable.close(); }
    catch (error) { await writable.abort().catch(() => {}); throw error; }
    return { name, bytes, savedAt, handle };
}

// Android sync archives contain only <game>.sav and <game>.ss0 through ss10.
const ZIP_LIMIT = 100 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function u16(value) { const out = new Uint8Array(2); new DataView(out.buffer).setUint16(0, value, true); return out; }
function u32(value) { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, value, true); return out; }
function concatParts(parts) { return concat(parts); }

function dosTimestamp(milliseconds) {
    const date = new Date(milliseconds);
    const year = Math.max(1980, Math.min(2107, date.getFullYear()));
    return [((date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)),
        (((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate())];
}

function zipEntry(name, bytes, modified) {
    const filename = encoder.encode(name), checksum = crc32(bytes);
    const [time, date] = dosTimestamp(modified);
    const local = concatParts([u32(0x04034b50), u16(20), u16(0x800), u16(0), u16(time), u16(date),
        u32(checksum), u32(bytes.length), u32(bytes.length), u16(filename.length), u16(0), filename, bytes]);
    const central = concatParts([u32(0x02014b50), u16(20), u16(20), u16(0x800), u16(0), u16(time), u16(date),
        u32(checksum), u32(bytes.length), u32(bytes.length), u16(filename.length), u16(0), u16(0), u16(0), u16(0),
        u32(0), u32(0), filename]);
    return { local, central };
}

export async function exportSaveArchive(path, gameName, system = 'gba') {
    const dir = await saveDirectory(path, false);
    const items = [];
    for (const name of [`${gameName}.sav`, ...Array.from({ length: system === 'gb' ? 10 : 11 }, (_, slot) => `${gameName}.ss${slot}`)]) {
        try {
            const file = await (await dir.getFileHandle(name)).getFile();
            if (file.size > MAX_FILE) throw new Error(`${name} 超过大小限制`);
            items.push(zipEntry(name, new Uint8Array(await file.arrayBuffer()), file.lastModified));
        } catch (error) { if (error.name !== 'NotFoundError') throw error; }
    }
    if (!items.length) throw new Error('当前游戏没有可导出的存档');
    let offset = 0;
    const central = [];
    for (const item of items) {
        const view = new DataView(item.central.buffer, item.central.byteOffset, item.central.byteLength);
        view.setUint32(42, offset, true);
        offset += item.local.length;
        central.push(item.central);
    }
    const directory = concatParts(central);
    const end = concatParts([u32(0x06054b50), u16(0), u16(0), u16(items.length), u16(items.length),
        u32(directory.length), u32(offset), u16(0)]);
    return new Blob([...items.map((item) => item.local), directory, end], { type: 'application/zip' });
}

function findZipEntries(bytes, gameName, system) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const minimum = Math.max(0, bytes.length - 65557);
    let end = -1;
    for (let position = bytes.length - 22; position >= minimum; --position) {
        if (view.getUint32(position, true) === 0x06054b50) { end = position; break; }
    }
    if (end < 0 || end + 22 + view.getUint16(end + 20, true) !== bytes.length ||
        view.getUint16(end + 4, true) || view.getUint16(end + 6, true) ||
        view.getUint16(end + 8, true) !== view.getUint16(end + 10, true)) throw new Error('ZIP 文件格式不支持');
    const count = view.getUint16(end + 10, true), directorySize = view.getUint32(end + 12, true);
    let position = view.getUint32(end + 16, true);
    const directoryEnd = position + directorySize;
    if (!count || count > 12 || directoryEnd > end) throw new Error('ZIP 存档条目数量或目录无效');
    const accepted = new Map();
    const allowed = new Set([`${gameName}.sav`, ...Array.from({ length: system === 'gb' ? 10 : 11 }, (_, slot) => `${gameName}.ss${slot}`)]);
    let total = 0;
    for (let i = 0; i < count; ++i) {
        if (position + 46 > directoryEnd || view.getUint32(position, true) !== 0x02014b50) throw new Error('ZIP 目录损坏');
        const flags = view.getUint16(position + 8, true), method = view.getUint16(position + 10, true);
        const crc = view.getUint32(position + 16, true), compressedSize = view.getUint32(position + 20, true);
        const size = view.getUint32(position + 24, true), nameLength = view.getUint16(position + 28, true);
        const extraLength = view.getUint16(position + 30, true), commentLength = view.getUint16(position + 32, true);
        const localOffset = view.getUint32(position + 42, true);
        const nameStart = position + 46, next = nameStart + nameLength + extraLength + commentLength;
        if (next > directoryEnd || size > MAX_FILE || compressedSize > MAX_FILE || (total += size) > ZIP_LIMIT || flags & 1) throw new Error('ZIP 存档大小或加密标记无效');
        let name;
        try { name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLength)); }
        catch { throw new Error('ZIP 文件名编码无效'); }
        if (allowed.has(name)) {
            if (accepted.has(name) || ![0, 8].includes(method)) throw new Error('ZIP 存档条目重复或压缩格式不支持');
            if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50 ||
                view.getUint16(localOffset + 6, true) !== flags || view.getUint16(localOffset + 8, true) !== method) throw new Error('ZIP 数据损坏');
            const localName = view.getUint16(localOffset + 26, true), localExtra = view.getUint16(localOffset + 28, true);
            const dataStart = localOffset + 30 + localName + localExtra;
            if (dataStart + compressedSize > bytes.length ||
                decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localName)) !== name) throw new Error('ZIP 数据超出文件范围');
            accepted.set(name, { method, crc, compressedSize, size, dataStart });
        }
        position = next;
    }
    if (position !== directoryEnd) throw new Error('ZIP 目录长度无效');
    if (!accepted.size) throw new Error('ZIP 中没有当前游戏的存档');
    return accepted;
}

async function readZipEntry(bytes, entry) {
    const compressed = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
    const data = entry.method === 0 ? compressed.slice() : await transform(compressed, true, MAX_FILE, 'deflate-raw');
    if (data.length !== entry.size || crc32(data) !== entry.crc) throw new Error('ZIP 存档校验失败');
    return data;
}

// Linkboy SST: validate every member (including ignored attachments), as Android does.
export async function readLinkboyState(bytes) {
    const invalid = () => { throw new Error('Linkboy SST 文件损坏或格式不支持'); };
    if (bytes.length < 22 || bytes.length > MAX_FILE || view(bytes).getUint32(0, true) !== 0x04034b50) invalid();
    const v = view(bytes);
    let end = bytes.length - 22;
    const minimum = Math.max(0, end - 0xffff);
    for (; end >= minimum; --end) {
        if (v.getUint32(end, true) === 0x06054b50 && end + 22 + v.getUint16(end + 20, true) === bytes.length) break;
    }
    if (end < minimum) invalid();
    const count = v.getUint16(end + 10, true);
    const directory = v.getUint32(end + 16, true);
    if (v.getUint16(end + 4, true) || v.getUint16(end + 6, true) || count < 1 || count > 16 ||
        v.getUint16(end + 8, true) !== count || directory + v.getUint32(end + 12, true) !== end) invalid();
    const names = new Set(), ranges = [];
    let cursor = directory, total = 0, state = null;
    for (let i = 0; i < count; ++i) {
        if (cursor + 46 > end || v.getUint32(cursor, true) !== 0x02014b50) invalid();
        const flags = v.getUint16(cursor + 8, true), method = v.getUint16(cursor + 10, true);
        const crc = v.getUint32(cursor + 16, true), compressedSize = v.getUint32(cursor + 20, true);
        const size = v.getUint32(cursor + 24, true), nameSize = v.getUint16(cursor + 28, true);
        const next = cursor + 46 + nameSize + v.getUint16(cursor + 30, true) + v.getUint16(cursor + 32, true);
        const local = v.getUint32(cursor + 42, true);
        if (!nameSize || next > end || flags & 0x2041 || ![0, 8].includes(method) ||
            v.getUint16(cursor + 34, true) || local + 30 > directory ||
            v.getUint32(local, true) !== 0x04034b50 || v.getUint16(local + 6, true) !== flags ||
            v.getUint16(local + 8, true) !== method) invalid();
        const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameSize));
        const limit = name === 'state' ? 0x80e78 : 2 * 1024 * 1024;
        total += size;
        if (names.has(name) || size > limit || total > 4 * 1024 * 1024 || compressedSize > MAX_FILE) invalid();
        names.add(name);
        const localNameSize = v.getUint16(local + 26, true);
        const dataStart = local + 30 + localNameSize + v.getUint16(local + 28, true);
        let dataEnd = dataStart + compressedSize;
        if (dataEnd > directory || decoder.decode(bytes.subarray(local + 30, local + 30 + localNameSize)) !== name) invalid();
        if (flags & 8) {
            // Java ZipOutputStream writes a descriptor after each compressed member.
            if (dataEnd + 12 > directory) invalid();
            if (v.getUint32(dataEnd, true) === 0x08074b50) dataEnd += 4;
            if (dataEnd + 12 > directory || v.getUint32(dataEnd, true) !== crc ||
                v.getUint32(dataEnd + 4, true) !== compressedSize || v.getUint32(dataEnd + 8, true) !== size) invalid();
            dataEnd += 12;
        } else if (v.getUint32(local + 14, true) !== crc || v.getUint32(local + 18, true) !== compressedSize ||
                   v.getUint32(local + 22, true) !== size) invalid();
        ranges.push([local, dataEnd]);
        const data = await readZipEntry(bytes, { method, crc, compressedSize, size, dataStart });
        if (name === 'state') state = data;
        cursor = next;
    }
    ranges.sort((a, b) => a[0] - b[0]);
    let position = 0;
    for (const [start, stop] of ranges) { if (start !== position) invalid(); position = stop; }
    if (cursor !== end || position !== directory || !state) invalid();
    return state;
}

export async function importSaveArchive(file, { path, gameName, core }) {
    if (file.size > ZIP_LIMIT) throw new Error('ZIP 存档文件过大');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const entries = findZipEntries(bytes, gameName, core.system);
    const decoded = new Map();
    const gbCrc = core.system === 'gb' ? view(core.saveState()).getUint32(4, true) : null;
    for (const [name, entry] of entries) {
        const data = await readZipEntry(bytes, entry);
        if (!name.endsWith('.sav')) {
            const { state } = await decodeState(data, core.system);
            if (gbCrc !== null && view(state).getUint32(4, true) !== gbCrc) {
                throw new Error('ZIP 中的即时存档与当前 ROM 不匹配');
            }
        }
        decoded.set(name, data);
    }
    const battery = decoded.get(`${gameName}.sav`);
    if (battery && !core.importBattery(battery)) throw new Error('电池存档容量与当前游戏不匹配');
    const dir = await saveDirectory(path);
    for (const [name, data] of decoded) await writeSave(dir, name, data, file.lastModified);
    if (decoded.has(`${gameName}.sav`)) {
        core.reset();
        await core.persistSram();
    }
    return [...decoded.keys()];
}
