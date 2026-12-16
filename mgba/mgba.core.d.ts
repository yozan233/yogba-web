/**
 * The running emulator, without the contract around it: one mGBA module, its audio
 * graph, input, picture and battery RAM. `mgba.sdk.ts` wraps it in the wasm-gaming
 * contract (MgbaSDK / MgbaPlay); nothing here is public API.
 *
 * Moved out of the 0.1 `load()` as it was — the loop, the audio clock, the input and
 * the live settings did not change with the contract.
 */
import { type MgbaConfig } from './mgba.config.js';
/**
 * Default keyboard bindings (KeyboardEvent.code → control). X/Z sit where A/B
 * do on the handheld: A is the right-hand button, B the left one.
 */
export declare const DEFAULT_KEYMAP: Readonly<Record<string, string>>;
export interface MgbaCoreInit {
    canvas: HTMLCanvasElement;
    expectedSystem?: 'gb' | 'gba';
    /** The cartridge (`.gba`, `.gb`, `.gbc`, `.sgb`), or a zip holding one. */
    rom: Uint8Array;
    /** A real GBA BIOS, or null for mGBA's high-level replacement. */
    bios: Uint8Array | null;
    /** OPFS folder for battery RAM: `mgba/<namespace>`. */
    storagePath: string;
    /** Android-compatible ROM basename; its battery is <name>.sav. */
    gameName?: string;
    onPersistenceError?: (error: unknown) => void;
    /** Key of the remembered live settings (localStorage). */
    settingsKey: string;
    persist: boolean;
    /** What the host asked for; this package's defaults and the remembered settings fill the rest. */
    options: Record<string, unknown>;
    jsUrl?: string | undefined;
    wasmUrl?: string | undefined;
    /** A new picture size or aspect, so the host can refit the canvas. */
    onResize?: () => void;
    /** An already rendered frame; the reusable ImageData is only valid synchronously. */
    onVideoFrame?: (image: ImageData, outputSized?: boolean, live?: boolean) => void;
    /** Physical output geometry for core-composited game frames. */
    getDisplaySize?: () => {
        width: number;
        height: number;
        dpr: number;
    } | null;
    /** Called after each batch of emulated frames, with how many ran (a performance counter). */
    onFrames?: (count: number, framerate: number) => void;
    onAudioStateChange?: (state: AudioContextState) => void;
}
/** The handheld's controls, as `setControls()` names them. */
export type MgbaControl = 'a' | 'b' | 'l' | 'r' | 'start' | 'select' | 'up' | 'down' | 'left' | 'right';
declare const SAVE_FORMATS: {
    readonly state: 0;
    readonly gogba: 1;
    readonly sgm: 2;
    readonly sna: 3;
    readonly stat: 4;
    readonly myboy: 5;
    readonly linkboy: 6;
    readonly sav: 7;
    readonly sharkport: 8;
    readonly gsv: 9;
};
export type MgbaSaveFormat = keyof typeof SAVE_FORMATS;
/** The player's bindings: physical keys (`KeyboardEvent.code`) and gamepad buttons (standard mapping). */
export interface MgbaControls {
    keys?: Partial<Record<MgbaControl, string>>;
    buttons?: Partial<Record<MgbaControl, number>>;
}
/** Default gamepad buttons (standard mapping) per control. */
export declare const DEFAULT_PADMAP: Readonly<Record<MgbaControl, number>>;
/** The running emulator, as `mgba.sdk.ts` drives it. */
export interface MgbaCore {
    /** Live settings; writes apply to the running game. */
    readonly config: MgbaConfig;
    /** Which core booted the ROM. */
    readonly system: 'gba' | 'gb';
    /** Width / height of the picture as shown. */
    aspect(): number;
    start(): void;
    pause(): void;
    resume(): void;
    resumeAudio(): void;
    /** Change emulation and audio playback speed together, from 0.2x to 6x, or Infinity for unlimited. */
    setSpeed(multiplier: number): void;
    setKeepAudioSpeed(enabled: boolean): void;
    /** Power cycle (re-mapping the cartridge if the system, model or BIOS choice changed). */
    reset(): void;
    /** Replace this core’s cheat sets atomically. Returns 0 or the rejected 1-based entry. */
    setCheats(entries: readonly {
        type: number;
        enabled: boolean;
        lines: readonly string[];
    }[]): number;
    saveState(): Uint8Array;
    /** False when the state is not this game's (or this build's), or mGBA refused it. */
    loadState(bytes: Uint8Array): boolean;
    /** Convert and apply an external save; returns Pizza Boy compatibility warning bits. */
    importSave(bytes: Uint8Array, format: MgbaSaveFormat): number;
    /** The last frame drawn, as a PNG. */
    snapshot(): Promise<Blob | null>;
    /** Battery/RTC to OPFS; true when either changed and was written. */
    persistSram(): Promise<boolean>;
    exportBattery(withRtc?: boolean): Uint8Array | null;
    importBattery(bytes: Uint8Array): boolean;
    exportRtc(): Uint8Array | null;
    importRtc(bytes: Uint8Array): boolean;
    /** Rebind keys and gamepad buttons; what is not given keeps its default. Live. */
    setControls(controls: MgbaControls): void;
    destroy(): Promise<void>;
}
/** Select only supported cartridge files; never treat an archive attachment as a ROM. */
export declare function extractRom(bytes: Uint8Array, archive?: boolean): Promise<{
    bytes: Uint8Array;
    name?: string;
}>;
export declare function preloadMgbaCore(jsUrl: string, wasmUrl: string): Promise<void>;
export declare function createMgbaCore(init: MgbaCoreInit): Promise<MgbaCore>;
export {};
//# sourceMappingURL=mgba.core.d.ts.map