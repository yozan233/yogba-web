/* Resolve layout before the page or its WASM dependencies can paint. */
(() => {
    const root = document.documentElement;
    const coarse = matchMedia("(pointer: coarse)");
    const narrow = matchMedia("(max-width: 620px)");
    const compact = matchMedia("(max-width: 1024px)");
    // Responsive emulation and some browsers can report a fine pointer briefly
    // while loading. The mobile browser hint keeps the first layout consistent.
    const mobileHint = navigator.userAgentData?.mobile ||
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

    root.classList.toggle("mobile-device", Boolean(mobileHint));

    function refresh() {
        const touch = Boolean(mobileHint || coarse.matches);
        root.classList.toggle("touch-device", touch);
        root.classList.toggle("small-touch-layout", touch && compact.matches);
        root.classList.toggle("compact-layout", narrow.matches || (touch && compact.matches));
    }
    refresh();
    for (const query of [coarse, narrow, compact]) query.addEventListener("change", refresh);
    let mode;
    try { mode = localStorage.getItem("yogba-control-mode"); } catch { /* optional */ }
    root.classList.toggle("startup-touch", mode === "touch" || (mode !== "keyboard" && root.classList.contains("touch-device")));
})();
