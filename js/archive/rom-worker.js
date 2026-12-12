// Only this dedicated worker loads the archive decoder and sees the input.
const MiB = 1024 * 1024;
const ARCHIVE_LIMIT = 64 * MiB;
const ROM_LIMIT = 64 * MiB;
const TOTAL_LIMIT = 256 * MiB;
const FILE_LIMIT = 2048;
const CHUNK = 64 * 1024;
const assetVersion = new URL(self.location.href).searchParams.get('v');

function asset(name) {
    const url = new URL(name, self.location.href);
    if (assetVersion) url.searchParams.set('v', assetVersion);
    return url.href;
}

let modulePromise;
const getModule = () => modulePromise ??= import(asset('arc-lib.js'))
    .then(({ default: create }) => create({ locateFile: asset }));
let mod, ptr = 0, length = 0, choices = [], busy = false;

function readVint(bytes, pos) {
    let value = 0;
    for (let i = 0; i < 5 && pos < bytes.length; i++) {
        const b = bytes[pos++];
        value += (b & 127) * (2 ** (7 * i));
        if (b < 128) return [value, pos];
    }
    throw new Error('RAR 文件头损坏或截断。');
}

function info(bytes) {
    const starts = magic => magic.every((v, i) => bytes[i] === v);
    if (starts([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return;
    if (!starts([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
        throw new Error('不是有效的 7z 或 RAR 压缩包。');
    }
    if (bytes[6] === 0 && bytes[9] === 0x73) {
        if (bytes[10] & 1) throw new Error('暂不支持 RAR 分卷，请先合并解压。');
        if (bytes[10] & 0x80) throw new Error('暂不支持加密压缩包。');
    } else if (bytes[6] === 1 && bytes[7] === 0) {
        let type, flags, size, pos;
        [, pos] = readVint(bytes, 12); // Header size follows the CRC32.
        [type, pos] = readVint(bytes, pos);
        [flags, pos] = readVint(bytes, pos);
        if (type === 4) throw new Error('暂不支持加密压缩包。');
        if (type !== 1) throw new Error('RAR 文件头无效。');
        if (flags & 1) [, pos] = readVint(bytes, pos);
        if (flags & 2) [, pos] = readVint(bytes, pos);
        [size] = readVint(bytes, pos); // Main archive flags.
        if (size & 1) throw new Error('暂不支持 RAR 分卷，请先合并解压。');
    }
}

function fail() {
    const address = mod._arc_error();
    const reason = address ? mod.UTF8ToString(address, 300) : '';
    if (/encrypt|password|passphrase/i.test(reason)) throw new Error('暂不支持加密压缩包。');
    if (/volume|split/i.test(reason)) throw new Error('暂不支持分卷压缩包，请先合并解压。');
    if (/unsupported|not supported/i.test(reason)) throw new Error('此压缩包使用了暂不支持的压缩方式。');
    throw new Error('无法解压：压缩包可能损坏、内容不完整，或内存不足。');
}

function open() {
    if (mod._arc_open(ptr, length) !== 0) fail();
}

function next() {
    const result = mod._arc_next();
    if (result < 0) fail();
    if (result > 0 && mod._arc_encrypted()) throw new Error('暂不支持加密压缩包。');
    return result > 0;
}

async function list(file) {
    if (!file?.size || file.size > ARCHIVE_LIMIT) throw new Error('压缩包不能超过 64 MiB。');
    if (/\.(?:part\d+\.rar|7z\.\d+|r\d{2})$/i.test(file.name)) {
        throw new Error('暂不支持分卷压缩包，请先合并解压。');
    }
    info(new Uint8Array(await file.slice(0, 128).arrayBuffer()));
    mod = await getModule();
    // The input lives only in this worker; the decoder is freed when the job ends.
    length = file.size;
    ptr = mod._malloc(length);
    if (!ptr) throw new Error('当前设备内存不足，无法读取压缩包。');
    mod.HEAPU8.set(new Uint8Array(await file.arrayBuffer()), ptr);
    open();
    let total = 0, index = 0;
    while (next()) {
        if (index >= FILE_LIMIT) throw new Error('压缩包条目过多（最多 2048 项）。');
        if (mod._arc_file()) {
            const size = mod._arc_size();
            if (!Number.isSafeInteger(size) || size < 0 || (total += size) > TOTAL_LIMIT) {
                throw new Error('压缩包解压后的总大小不能超过 256 MiB。');
            }
            const addr = mod._arc_name();
            const path = addr ? mod.UTF8ToString(addr, 2049) : '';
            const name = path.split(/[\\/]/).pop();
            if (path.length <= 2048 && name && /\.(gba|gbc?)$/i.test(name) && !path.split(/[\\/]/).includes('__MACOSX') && !name.startsWith('._')) {
                choices.push({ id: index, name, path, size, tooLarge: size > ROM_LIMIT });
            }
        }
        index++;
    }
    mod._arc_close();
    return choices;
}

function extract(id) {
    const pick = choices.find(x => x.id === id);
    if (!pick || pick.tooLarge || !pick.size) throw new Error('这个 ROM 为空或超过 64 MiB。');
    open();
    for (let i = 0; i <= id; i++) if (!next()) fail();
    if (!mod._arc_file() || mod._arc_size() !== pick.size) fail();
    const scratch = mod._malloc(CHUNK);
    if (!scratch) throw new Error('当前设备内存不足，无法解压 ROM。');
    try {
        const bytes = new Uint8Array(pick.size);
        let pos = 0;
        while (pos < bytes.length) {
            const n = mod._arc_read(scratch, Math.min(CHUNK, bytes.length - pos));
            if (n <= 0) fail();
            bytes.set(mod.HEAPU8.subarray(scratch, scratch + n), pos);
            pos += n;
        }
        if (mod._arc_read(scratch, 1) !== 0) fail(); // Confirm EOF/CRC, not just header size.
        return { name: pick.name, bytes };
    } finally {
        mod._free(scratch);
        mod._arc_close();
        mod._free(ptr);
        ptr = 0;
    }
}

self.onmessage = async ({ data }) => {
    if (busy) return;
    busy = true;
    try {
        if (data.op === 'list' && !ptr) {
            self.postMessage({ ok: true, choices: await list(data.file) });
        } else if (data.op === 'extract' && ptr) {
            const { name, bytes } = extract(data.id);
            self.postMessage({ ok: true, name, bytes }, [bytes.buffer]);
        } else {
            throw new Error('解压任务已结束。');
        }
    } catch (error) {
        self.postMessage({ ok: false, message: error instanceof WebAssembly.RuntimeError
            ? '压缩包无法处理，可能已损坏或超出设备内存。' : error.message });
    } finally {
        busy = false;
    }
};
