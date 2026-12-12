// Keep the native-size Canvas2D as the frame store for screenshots, saves and fallback.
export function createPixelPresenter(source) {

    const output = document.createElement("canvas");
    output.className = "pixel-output";
    output.setAttribute("aria-hidden", "true");
    output.hidden = true;
    const gl = output.getContext("webgl", {
        alpha: false, antialias: false, depth: false, stencil: false,
    });
    if (!gl) return null;

    let texture, viewportLimit, textureSizeUniform, prescaleUniform;
    let frameWidth = 0, frameHeight = 0, fittedWidth = 0, fittedHeight = 0;
    let hasFrame = false, fitted = false, positioned = false, textureCurrent = false;
    const hide = () => {
        output.hidden = true;
        source.classList.remove("pixel-source");
    };
    function shader(type, code) {
        const item = gl.createShader(type);
        gl.shaderSource(item, code);
        gl.compileShader(item);
        if (!gl.getShaderParameter(item, gl.COMPILE_STATUS)) {
            const error = gl.getShaderInfoLog(item);
            gl.deleteShader(item);
            throw new Error(error || "Could not compile pixel shader");
        }
        return item;
    }

    function initialize() {
        const vertex = shader(gl.VERTEX_SHADER, `
            attribute vec2 position;
            varying highp vec2 uv;
            void main() {
                gl_Position = vec4(position, 0.0, 1.0);
                uv = vec2(position.x + 1.0, 1.0 - position.y) * 0.5;
            }`);
        const fragment = shader(gl.FRAGMENT_SHADER, `
            precision highp float;
            varying highp vec2 uv;
            uniform sampler2D frame;
            uniform vec2 textureSize;
            uniform vec2 prescale;
            void main() {
                // Same as LibretroDroid f52701b: nearest integer prescale,
                // then linear sampling only near the pixel boundaries.
                vec2 texel = uv * textureSize;
                vec2 centerOffset = fract(texel) - vec2(0.5);
                vec2 region = vec2(0.5) - vec2(0.5) / max(prescale, vec2(1.0));
                vec2 offset = (centerOffset - clamp(centerOffset, -region, region)) * prescale;
                vec2 sampleCoords = (floor(texel) + vec2(0.5) + offset) / textureSize;
                gl_FragColor = vec4(texture2D(frame, sampleCoords).rgb, 1.0);
            }`);
        const program = gl.createProgram();
        gl.attachShader(program, vertex);
        gl.attachShader(program, fragment);
        gl.linkProgram(program);
        gl.deleteShader(vertex);
        gl.deleteShader(fragment);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const error = gl.getProgramInfoLog(program);
            gl.deleteProgram(program);
            throw new Error(error || "Could not link pixel shader");
        }
        gl.useProgram(program);
        textureSizeUniform = gl.getUniformLocation(program, "textureSize");
        prescaleUniform = gl.getUniformLocation(program, "prescale");
        const vertices = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        const position = gl.getAttribLocation(program, "position");
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
        gl.deleteProgram(program);
        texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        viewportLimit = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
        frameWidth = frameHeight = 0;
        positioned = textureCurrent = false;
    }

    function draw() {
        if (!fitted) return;
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        if (output.hidden) {
            output.hidden = false;
            source.classList.add("pixel-source");
        }
    }

    // An integer axis samples exact centers even when the other axis is fractional.
    function sharpPrescale(outputPixels, sourcePixels) {
        const scale = outputPixels / sourcePixels;
        if (!Number.isFinite(scale) || scale <= 0 || Math.abs(scale - Math.round(scale)) <= 0.0001) return 0;
        return Math.max(1, Math.floor(scale));
    }

    const screen = source.parentElement;
    function fit() {
        const bounds = screen.getBoundingClientRect();
        const lcd = source.getBoundingClientRect();
        const aspect = source.width / source.height;
        const width = Math.min(lcd.width, lcd.height * aspect);
        const height = width / aspect;
        const topAligned = getComputedStyle(source).objectPosition.split(" ")[1] === "0%";
        const left = lcd.left + (lcd.width - width) / 2;
        const top = lcd.top + (topAligned ? 0 : (lcd.height - height) / 2);
        const dpr = window.devicePixelRatio || 1;
        const x = Math.round(left * dpr), y = Math.round(top * dpr);
        const w = Math.round((left + width) * dpr) - x;
        const h = Math.round((top + height) * dpr) - y;
        positioned = true;
        fittedWidth = source.width;
        fittedHeight = source.height;
        const scaleX = sharpPrescale(w, source.width);
        const scaleY = sharpPrescale(h, source.height);
        // Use physical pixels after snapping the game viewport to the device grid.
        // Both axes at integer scales keep the unfiltered Canvas2D path.
        fitted = (scaleX > 0 || scaleY > 0) && w > 0 && h > 0
            && w <= viewportLimit[0] && h <= viewportLimit[1];
        if (fitted) {
            if (output.width !== w) output.width = w;
            if (output.height !== h) output.height = h;
            output.style.left = x / dpr - bounds.left + "px";
            output.style.top = y / dpr - bounds.top + "px";
            output.style.width = w / dpr + "px";
            output.style.height = h / dpr + "px";
            fitted = gl.drawingBufferWidth === w && gl.drawingBufferHeight === h;
            if (fitted) {
                gl.viewport(0, 0, w, h);
                gl.uniform2f(textureSizeUniform, source.width, source.height);
                gl.uniform2f(prescaleUniform, scaleX, scaleY);
            }
        }
        if (!fitted) {
            textureCurrent = false;
            hide();
        }
    }

    function present(image) {
        hasFrame = true;
        if (!texture) return;
        const w = source.width, h = source.height;
        if (!positioned || fittedWidth !== w || fittedHeight !== h) fit();
        if (!fitted) return;
        if (frameWidth !== w || frameHeight !== h) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            frameWidth = w;
            frameHeight = h;
        }
        if (image) {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, image.data);
        } else {
            // Save previews and context restore are infrequent; the frame loop
            // uploads ImageData directly, without reading back the 2D canvas.
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
        }
        textureCurrent = true;
        draw();
    }

    try { initialize(); }
    catch (error) {
        console.warn("[yoGBA] WebGL pixel rendering unavailable:", error);
        return null;
    }

    const refit = () => {
        if (!hasFrame || !texture) return;
        fit();
        if (!fitted) return;
        if (textureCurrent && frameWidth === source.width && frameHeight === source.height) draw();
        else present();
    };
    output.addEventListener("webglcontextlost", event => {
        event.preventDefault();
        texture = null;
        hide();
    });
    output.addEventListener("webglcontextrestored", () => {
        try {
            initialize();
            if (hasFrame) present();
        } catch (error) {
            texture = null;
            hide();
            console.warn("[yoGBA] WebGL pixel rendering could not restart:", error);
        }
    });

    source.after(output);
    const observer = new ResizeObserver(refit);
    observer.observe(source);
    window.addEventListener("resize", refit);
    window.addEventListener("scroll", refit, { passive: true });
    document.addEventListener("fullscreenchange", refit);
    document.addEventListener("webkitfullscreenchange", refit);
    // Moving between monitors can change DPR without changing the CSS box.
    function watchDpr() {
        matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener("change", () => {
            refit();
            watchDpr();
        }, { once: true });
    }
    watchDpr();
    return {
        present,
        reset() {
            hasFrame = textureCurrent = false;
            hide();
        },
    };
}
