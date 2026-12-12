export const GBA_CHEAT_TYPES = { auto: 0, cb: 1, gs1: 2, gs3: 3, raw: 4 };

export function normalizeGbaCheat(code, type) {
    if (!Object.hasOwn(GBA_CHEAT_TYPES, type)) throw new Error("请选择作弊码类型。");
    const lines = code.trim().toUpperCase().split(/[\r\n+]+/).map(line => line.trim()).filter(Boolean);
    if (!lines.length || lines.length > 256) throw new Error("请输入 1–256 行作弊码。");
    return lines.map((line, index) => {
        const match = /^([0-9A-F]{8})[ \t]*(:?)[ \t]*([0-9A-F]{2}|[0-9A-F]{4}|[0-9A-F]{8})$/.exec(line);
        const invalid = () => { throw new Error("第 " + (index + 1) + " 行格式不正确。"); };
        if (!match) invalid();
        const [, address, colon, value] = match;
        if (type === "raw" || (type === "auto" && (colon || value.length === 2 ||
            (value.length === 4 && /^(02|03)/.test(address))))) return address + ":" + value;
        if (colon || !(type === "cb" ? value.length === 4 :
            type === "auto" ? value.length !== 2 : value.length === 8)) invalid();
        return address + " " + value;
    });
}

export const GB_CHEAT_TYPES = { auto: 0, gs: 1, genie: 2 };

export function normalizeGbCheat(code, type) {
    if (!Object.hasOwn(GB_CHEAT_TYPES, type)) throw new Error("请选择作弊码类型。");
    const lines = code.trim().toUpperCase().split(/[\s+]+/).filter(Boolean);
    if (!lines.length || lines.length > 256) throw new Error("请输入 1–256 行作弊码。");
    return lines.map((line, index) => {
        if (type !== "genie" && /^[0-9A-F]{8}$/.test(line)) return line;
        if (type !== "gs" && /^[0-9A-F]{3}-[0-9A-F]{3}(?:-[0-9A-F]{3})?$/.test(line) &&
            Number.parseInt(line[6], 16) >= 8) return line;
        throw new Error("第 " + (index + 1) + " 行格式不正确。");
    });
}

export function createCheatDialog({ dialog, onPause, onPersistenceError }) {
    const $ = id => document.getElementById(id);
    const rows = $("cheat-list");
    const form = $("cheat-form");
    const name = $("cheat-name");
    const type = $("cheat-type");
    const typeToggle = $("cheat-type-toggle");
    const typeMenu = $("cheat-type-menu");
    const allTypeOptions = [...typeMenu.querySelectorAll("button")];
    let typeOptions = [];
    const code = $("cheat-code");
    const note = $("cheat-note");
    const notePosition = $("cheat-note-position");
    const selectionIcon = $("keep-audio-speed").querySelector(".round-check-icon");
    const add = $("cheat-new");
    let core = null, storageKey = "", entries = [], editing = -1;
    let types = GBA_CHEAT_TYPES, normalize = normalizeGbaCheat;

    function install(next) {
        try {
            if (!core) return false;
            const result = core.setCheats(next.map(entry => ({
                type: types[entry.type], enabled: entry.enabled,
                lines: normalize(entry.code, entry.type),
            })));
            if (result) throw new Error(result > 0 ? "第 " + result + " 项作弊码无效或不完整。" : "无法应用作弊码。");
            return true;
        } catch (error) {
            note.textContent = error.message;
            return false;
        }
    }

    function save(next) {
        note.textContent = "";
        if (!install(next)) return false;
        entries = next;
        try {
            if (entries.length) localStorage.setItem(storageKey, JSON.stringify(entries));
            else localStorage.removeItem(storageKey);
        } catch {
            note.textContent = "已应用，但浏览器未能保存作弊码。";
        }
        return true;
    }

    function iconButton(icon, label, callback) {
        const element = document.createElement("button");
        element.type = "button";
        element.className = "cheat-icon-button cheat-icon-" + icon;
        element.setAttribute("aria-label", label);
        element.title = label;
        element.addEventListener("click", callback);
        return element;
    }

    function render() {
        rows.replaceChildren();
        if (!entries.length) rows.textContent = "暂无作弊码";
        entries.forEach((entry, index) => {
            const row = document.createElement("li");
            const label = document.createElement("label");
            const toggle = document.createElement("input");
            toggle.type = "checkbox";
            toggle.checked = entry.enabled;
            const title = entry.name || normalize(entry.code, entry.type).map(line => line.replace(":", " ")).join(";");
            label.append(toggle, selectionIcon.cloneNode(true), title);
            toggle.addEventListener("change", () => {
                if (!save(entries.map((item, i) => i === index ? { ...item, enabled: toggle.checked } : item))) {
                    toggle.checked = !toggle.checked;
                }
            });
            row.append(label, iconButton("edit", "编辑", () => edit(index)), iconButton("delete", "删除", () => {
                if (save(entries.filter((_, i) => i !== index))) { render(); add.focus(); }
            }));
            rows.append(row);
        });
        add.disabled = entries.length >= 128;
    }

    function setType(value) {
        type.value = value;
        for (const option of typeOptions) {
            const selected = value === option.dataset.type;
            option.setAttribute("aria-checked", String(selected));
            if (selected) $("cheat-type-label").textContent = option.textContent;
        }
    }

    function closeTypes(restoreFocus = false) {
        if (typeMenu.hidden) return;
        typeMenu.hidden = true;
        typeToggle.setAttribute("aria-expanded", "false");
        if (restoreFocus) typeToggle.focus();
    }

    function openTypes(option = typeOptions.find(item => item.dataset.type === type.value)) {
        typeMenu.hidden = false;
        typeToggle.setAttribute("aria-expanded", "true");
        const rect = typeToggle.getBoundingClientRect();
        const above = rect.top - 12, below = innerHeight - rect.bottom - 12;
        const opensUp = typeMenu.scrollHeight > below && above > below;
        typeMenu.style.maxHeight = Math.max(36, opensUp ? above : below) + "px";
        typeMenu.style.width = rect.width + "px";
        typeMenu.style.left = rect.left + "px";
        typeMenu.style.top = (opensUp ? rect.top - typeMenu.offsetHeight - 4 : rect.bottom + 4) + "px";
        option?.focus({ preventScroll: true });
        if (option && option.offsetTop + option.offsetHeight > typeMenu.clientHeight) typeMenu.scrollTop = option.offsetTop;
    }

    typeToggle.addEventListener("click", () => typeMenu.hidden ? openTypes() : closeTypes(true));
    typeToggle.addEventListener("keydown", event => {
        if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        openTypes(event.key === "ArrowUp" ? typeOptions.at(-1) : undefined);
    });
    for (const item of allTypeOptions) item.addEventListener("click", () => {
        setType(item.dataset.type);
        closeTypes(true);
    });
    typeMenu.addEventListener("keydown", event => {
        if (event.key === "Tab") { closeTypes(true); return; }
        if (!["Escape", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        if (event.key === "Escape") { closeTypes(true); return; }
        const index = typeOptions.indexOf(document.activeElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? typeOptions.length - 1 :
            (index + (event.key === "ArrowDown" ? 1 : typeOptions.length - 1)) % typeOptions.length;
        typeOptions[next].focus();
    });
    dialog.addEventListener("pointerdown", event => {
        if (!typeMenu.contains(event.target) && !typeToggle.contains(event.target)) closeTypes();
    });
    window.addEventListener("resize", () => closeTypes());
    dialog.querySelector(".dialog-scroll").addEventListener("scroll", () => closeTypes());

    function edit(index) {
        editing = index;
        const entry = entries[index];
        name.value = entry?.name ?? "";
        setType(entry?.type ?? "auto");
        code.value = entry?.code ?? "";
        note.textContent = "";
        rows.hidden = add.hidden = true;
        form.hidden = false;
        notePosition.before(note);
        name.focus();
    }

    function showList() {
        closeTypes();
        add.after(note);
        form.hidden = true;
        rows.hidden = add.hidden = false;
        render();
    }

    $("cheat-close").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => { closeTypes(); onPause(); });
    for (const event of ["keydown", "keyup"]) dialog.addEventListener(event, e => e.stopPropagation());
    add.addEventListener("click", () => edit(-1));
    $("cheat-cancel").addEventListener("click", () => { note.textContent = ""; showList(); add.focus(); });
    form.addEventListener("submit", event => {
        event.preventDefault();
        const text = name.value.trim();
        const next = entries.slice();
        const entry = { name: text, code: code.value.trim(), type: type.value, enabled: entries[editing]?.enabled ?? true };
        if (editing < 0) next.push(entry);
        else next[editing] = entry;
        if (save(next)) { showList(); add.focus(); }
    });

    return {
        bind(nextCore, namespace) {
            core = nextCore;
            const isGb = core?.system === "gb";
            types = isGb ? GB_CHEAT_TYPES : GBA_CHEAT_TYPES;
            normalize = isGb ? normalizeGbCheat : normalizeGbaCheat;
            storageKey = (isGb ? "yogba-gb-cheats:" : "yogba-gba-cheats:") + namespace;
            for (const option of allTypeOptions) option.hidden = !Object.hasOwn(types, option.dataset.type);
            typeOptions = allTypeOptions.filter(option => !option.hidden);
            entries = [];
            note.textContent = "";
            if (!core) return;
            try {
                const saved = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
                if (!Array.isArray(saved) || saved.length > 128 || !saved.every(entry =>
                    entry && typeof entry.name === "string" && typeof entry.code === "string" &&
                    typeof entry.enabled === "boolean" && Object.hasOwn(types, entry.type))) {
                    throw new Error();
                }
                if (saved.length && !install(saved)) throw new Error();
                entries = saved;
            } catch {
                onPersistenceError("未能恢复此游戏的作弊码。");
            }
        },
        open() {
            if (!core) return false;
            note.textContent = "";
            showList();
            dialog.showModal();
            onPause();
            return true;
        },
    };
}
