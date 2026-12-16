// The source canvas supplies the idle image and game aspect, not live pixels.
export function createPixelPresenter(source, useWebGL = true) {

    const output = document.createElement("canvas");
    output.className = "pixel-output";
    output.setAttribute("aria-hidden", "true");
    output.hidden = true;
    const gl = useWebGL ? output.getContext("webgl", {
        alpha: false, antialias: false, depth: false, stencil: false,
    }) : null;
    const ctx = gl ? null : output.getContext("2d", { alpha: false });
    if (!gl && !ctx) return null;
    let outputSized = false, displayImage, uniformsDirty = true;
    let outputDpr = 1, sizeFallback;

    let texture, viewportLimit, textureSizeUniform, prescaleUniform;
    let frameWidth = 0, frameHeight = 0, fittedWidth = 0, fittedHeight = 0;
    let hasFrame = false, fitted = false, positioned = false, textureCurrent = false, idleFrame = false;
    let holdingIdle = false;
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
        uniformsDirty = true;
    }

    function draw() {
        if (!fitted) return;
        if (gl) {
            if (uniformsDirty) {
                gl.uniform2f(textureSizeUniform, frameWidth, frameHeight);
                gl.uniform2f(prescaleUniform,
                    idleFrame || outputSized ? 1 : sharpPrescale(output.width, frameWidth),
                    idleFrame || outputSized ? 1 : sharpPrescale(output.height, frameHeight));
                uniformsDirty = false;
            }
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        } else if (outputSized && displayImage) {
            if (displayImage.width === output.width && displayImage.height === output.height) {
                ctx.putImageData(displayImage, 0, 0);
            } else {
                sizeFallback ??= document.createElement("canvas");
                if (sizeFallback.width !== displayImage.width) sizeFallback.width = displayImage.width;
                if (sizeFallback.height !== displayImage.height) sizeFallback.height = displayImage.height;
                sizeFallback.getContext("2d").putImageData(displayImage, 0, 0);
                ctx.imageSmoothingEnabled = true;
                ctx.drawImage(sizeFallback, 0, 0, output.width, output.height);
            }
        } else {
            ctx.imageSmoothingEnabled = idleFrame || source.style.imageRendering !== "pixelated";
            ctx.drawImage(source, 0, 0, output.width, output.height);
        }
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
        const dpr = outputDpr = window.devicePixelRatio || 1;
        const x = Math.round(left * dpr), y = Math.round(top * dpr);
        const w = Math.round((left + width) * dpr) - x;
        const h = Math.round((top + height) * dpr) - y;
        positioned = true;
        fittedWidth = source.width;
        fittedHeight = source.height;
        uniformsDirty = true;
        // Use physical pixels after snapping the game viewport to the device grid.
        // A single visible output is shared by idle and gameplay. At integer
        // scales the shader samples exact texel centers, like the native 2D path.
        fitted = w > 0 && h > 0
            && (gl ? w <= viewportLimit[0] && h <= viewportLimit[1] : w <= 8192 && h <= 8192 && w * h <= 8388608);
        if (fitted) {
            if (output.width !== w) output.width = w;
            if (output.height !== h) output.height = h;
            output.style.left = x / dpr - bounds.left + "px";
            output.style.top = y / dpr - bounds.top + "px";
            output.style.width = w / dpr + "px";
            output.style.height = h / dpr + "px";
            if (gl) {
                fitted = gl.drawingBufferWidth === w && gl.drawingBufferHeight === h;
                if (fitted) gl.viewport(0, 0, w, h);
            }
        }
        if (!fitted) {
            textureCurrent = false;
            hide();
        }
    }

    function displaySize() {
        if (gl && !texture) return null;
        if (!positioned || fittedWidth !== source.width || fittedHeight !== source.height) fit();
        if (!fitted) return null;
        return { width: output.width, height: output.height, dpr: outputDpr };
    }

    function present(image, idle = false, sized = false) {
        if (idleFrame !== idle || outputSized !== sized) uniformsDirty = true;
        idleFrame = idle;
        outputSized = sized;
        displayImage = sized ? image : null;
        hasFrame = true;
        if (!displaySize()) return;
        if (ctx) { draw(); return; }
        const w = image?.width ?? source.width, h = image?.height ?? source.height;
        if (frameWidth !== w || frameHeight !== h) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            frameWidth = w;
            frameHeight = h;
            uniformsDirty = true;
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

    try { if (gl) initialize(); }
    catch (error) {
        console.warn("[yoGBA] WebGL pixel rendering unavailable:", error);
        return createPixelPresenter(source, false);
    }

    const refit = () => {
        if (holdingIdle) return;
        if (!hasFrame || (gl && !texture)) return;
        // A new composite at the resized output arrives on the next frame.
        if (outputSized) { positioned = false; return; }
        fit();
        if (!fitted) return;
        if (ctx || (textureCurrent && frameWidth === source.width && frameHeight === source.height)) draw();
        else present(null, idleFrame);
    };
    output.addEventListener("webglcontextlost", event => {
        event.preventDefault();
        texture = null;
        hide();
    });
    output.addEventListener("webglcontextrestored", () => {
        try {
            initialize();
            if (hasFrame && !holdingIdle) present(displayImage, idleFrame, outputSized);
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
        // Core setup and auto-save previews can replace the hidden frame store
        // before the first live frame. Keep the displayed idle pixels until
        // that frame (and its stamp, if any) can replace them in one draw.
        holdIdle() {
            holdingIdle = idleFrame && hasFrame && !output.hidden;
        },
        displaySize,
        present(image, sized = false, live = false) {
            if (holdingIdle) {
                if (!live) return;
                holdingIdle = false;
            }
            present(image, false, sized);
        },
        presentIdle: () => present(null, true),
        reset() {
            hasFrame = textureCurrent = holdingIdle = false;
            displayImage = null;
            outputSized = false;
            hide();
        },
    };
}
