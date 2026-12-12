// Each load gets its own Worker and releases the decoder when finished.
export const isExtraArchive = name => /\.(?:7z|rar)$/i.test(name);

export async function openArchiveRom(file) {
    const version = new URL(import.meta.url).searchParams.get('v');
    const workerUrl = new URL('./archive/rom-worker.js', import.meta.url);
    if (version) workerUrl.searchParams.set('v', version);
    const worker = new Worker(workerUrl, { type: 'module' });
    const request = payload => {
        let timeout;
        return new Promise((resolve, reject) => {
            const fail = message => reject(new Error(message));
            timeout = setTimeout(() => fail('解压超时，可先用解压软件取出 ROM。'), 30000);
            worker.onerror = worker.onmessageerror = () => fail('无法加载解压模块，请刷新后重试。');
            worker.onmessage = ({ data }) => data.ok ? resolve(data) : fail(data.message);
            worker.postMessage(payload);
        }).finally(() => {
            clearTimeout(timeout);
            worker.onmessage = worker.onerror = worker.onmessageerror = null;
        });
    };

    try {
        const { choices } = await request({ op: 'list', file });
        if (!choices.length) throw new Error('压缩包里没有 .gba、.gb 或 .gbc 游戏文件。');
        const selected = choices.find(entry => entry.size > 0 && !entry.tooLarge);
        if (!selected) throw new Error('压缩包中的 ROM 为空或超过 64 MiB。');
        const { bytes, name } = await request({ op: 'extract', id: selected.id });
        return { bytes, name };
    } finally {
        worker.terminate();
    }
}
