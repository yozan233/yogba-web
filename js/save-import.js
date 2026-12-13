import { AUTO_SLOT, MAX_FILE, decodeState, prepareImportedState, readLinkboyState, importSaveArchive } from './save-files.js';

const FORMATS = ['sav', 'sgm', 'sna', 'stat', 'sst', 'gsv', 'sps', 'xps',
    ...Array.from({ length: 11 }, (_, slot) => 'ss' + slot),
    ...Array.from({ length: 11 }, (_, slot) => 'st' + slot)];
const ZIP_ACCEPT = '.zip,application/zip,application/x-zip-compressed';
export const saveImportAccept = system => [ZIP_ACCEPT, ...(system === 'gb'
    ? ['sav', ...Array.from({ length: 10 }, (_, slot) => 'ss' + slot)]
    : FORMATS).map(extension => '.' + extension)].join(',');
const ascii = new TextEncoder();
const startsWith = (bytes, text) => ascii.encode(text).every((value, i) => bytes[i] === value);

export async function importSaveFile(file, context) {
    const extension = file.name.split('.').pop().toLowerCase();
    const zipHeader = extension !== 'zip' && !FORMATS.includes(extension)
        ? new Uint8Array(await file.slice(0, 4).arrayBuffer()) : null;
    // Mobile file providers can hand back a valid archive under a generic name.
    // Keep .sst on its own Linkboy importer even though its container is ZIP.
    if (extension === 'zip' || (!FORMATS.includes(extension) &&
        [0x50, 0x4b, 0x03, 0x04].every((byte, i) => byte === zipHeader?.[i]))) {
        const names = await importSaveArchive(file, context);
        const autoSlot = context.core.system === 'gb' ? 0 : AUTO_SLOT;
        return { archive: true, count: names.length, hasAuto: names.includes(`${context.gameName}.ss${autoSlot}`), warnings: 0 };
    }
    if (!FORMATS.includes(extension) || !file.size || file.size > MAX_FILE) {
        throw new Error('存档格式不支持或文件超过 8 MiB');
    }
    let bytes = new Uint8Array(await file.arrayBuffer());
    let format;
    const png = [137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value);
    if (context.core.system === 'gb') {
        if (png || /^ss[0-9]$/.test(extension)) {
            bytes = (await decodeState(bytes, 'gb')).state;
            format = 'state';
        } else if (extension === 'sav') {
            format = 'sav';
        } else {
            throw new Error('GB/GBC 仅支持 PC 版即时存档和 .sav 电池存档');
        }
    // GBA keeps its Android-compatible import formats.
    } else if (png) {
        bytes = prepareImportedState((await decodeState(bytes, 'gba')).state);
        format = 'state';
    } else if (bytes.length >= 0x61000 && new DataView(bytes.buffer).getUint32(0, true) >= 0x01000000 &&
               new DataView(bytes.buffer).getUint32(0, true) <= 0x0100000b) {
        const goGba = /^st(10|[0-9])$/.test(extension) && new DataView(bytes.buffer).getUint32(0, true) === 0x0100000b;
        bytes = prepareImportedState(bytes, goGba);
        format = goGba ? 'gogba' : 'state';
    } else if (startsWith(bytes, '\r\0\0\0SharkPortSave')) {
        format = 'sharkport';
    } else if (startsWith(bytes, 'ADVSAVEG')) {
        format = 'gsv';
    } else if (startsWith(bytes, 'NO$GBA SNAPSHOT\x1a') || extension === 'sna') {
        format = 'sna';
    } else if (extension === 'stat') {
        format = 'stat';
    } else if (extension === 'sgm') {
        format = 'sgm';
    } else if (extension === 'sst') {
        bytes = await readLinkboyState(bytes);
        format = 'linkboy';
    } else if (/^st(10|[0-9])$/.test(extension) || (bytes[0] === 0x1f && bytes[1] === 0x8b)) {
        format = 'myboy';
    } else if (/^ss(10|[0-9])$/.test(extension)) {
        throw new Error('即时存档文件损坏或格式不支持');
    } else {
        format = 'sav';
    }
    const warnings = context.core.importSave(bytes, format);
    let persistenceError = null;
    try { await context.core.persistSram(); }
    catch (error) { persistenceError = error; }
    // Like Android's individual import, apply to the current session without
    // replacing a numbered slot. The user can save the imported progress later.
    return { archive: false, count: 1, warnings, persistenceError };
}
