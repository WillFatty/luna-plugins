import type { LunaUnload } from "@luna/core";
import { PlayState, safeInterval } from "@luna/lib";
import { settings } from "./Settings";
import { requestSystemAudio, updateFields } from "./index.native";

declare global {
    interface Window {
        __apiOpenSystemAudio?: () => Promise<string>;
    }
}

/** Number of frequency bands in the `spectrum` field. */
export const SPECTRUM_BANDS = 32;

const FPS = 30;
const MIN_HZ = 40;
const MAX_HZ = 16000;
const FFT_SIZE = 2048;
const RETRY_MS = 500;

/** `HTMLMediaElement.captureStream` is missing from TypeScript's DOM lib. */
type CapturableMedia = HTMLMediaElement & { captureStream?: () => MediaStream; webkitAudioDecodedByteCount?: number };

type Tap = {
    context: AudioContext;
    analyser: AnalyserNode;
    source: MediaStreamAudioSourceNode;
    /** The page element being tapped, or undefined for a system audio capture. */
    element?: HTMLMediaElement;
    stream: MediaStream;
    bins: Uint8Array<ArrayBuffer>;
    /** First FFT bin of each band, plus one end sentinel. */
    edges: number[];
};

let tap: Tap | undefined;
let lastSent: string | undefined;
let lastStatus: string | undefined;
let retryAt = 0;
/** A system audio capture is being opened; it takes a moment and must not be started twice. */
let opening = false;

/** Every media element in the page, playing ones first. */
const mediaElements = (): CapturableMedia[] => {
    const elements = [...document.querySelectorAll<CapturableMedia>("video, audio")];
    const playing = (el: HTMLMediaElement) => !el.paused && !el.ended;
    return [...elements.filter(playing), ...elements.filter((el) => !playing(el))];
};

/** One short line per element, for `spectrumStatus` when no element has audio to read. */
const describe = (elements: CapturableMedia[]): string =>
    elements
        .map((el) => {
            const decoded = el.webkitAudioDecodedByteCount ?? "?";
            return `${el.tagName.toLowerCase()}[${el.paused ? "paused" : "playing"},${el.muted ? "muted," : ""}ready=${el.readyState},audioBytes=${decoded}]`;
        })
        .join(" ");

/** Log-spaced band edges, as FFT bin indexes. */
const bandEdges = (sampleRate: number, binCount: number): number[] => {
    const hzPerBin = sampleRate / 2 / binCount;
    const edges: number[] = [];
    for (let i = 0; i <= SPECTRUM_BANDS; i++) {
        const hz = MIN_HZ * (MAX_HZ / MIN_HZ) ** (i / SPECTRUM_BANDS);
        // Every band covers at least one bin, so the low bands don't repeat each other.
        const bin = Math.max(Math.round(hz / hzPerBin), (edges[i - 1] ?? 0) + 1);
        edges.push(Math.min(bin, binCount));
    }
    return edges;
};

const closeTap = () => {
    if (!tap) return;
    for (const track of tap.stream.getTracks()) track.stop();
    tap.source.disconnect();
    tap.analyser.disconnect();
    void tap.context.close();
    tap = undefined;
};

/**
 * Tap the audio element without touching playback: `captureStream` copies what the element plays,
 * so nothing is rerouted and the output keeps going where it was. TIDAL's native player (BTS
 * tracks) plays outside the page, so there is no element to tap and this returns undefined.
 */
const openTap = (): Tap | undefined => {
    const elements = mediaElements();
    if (elements.length === 0) {
        if (!settings.systemAudio) setStatus("no-media-element");
        return;
    }

    let element: CapturableMedia | undefined;
    let stream: MediaStream | undefined;
    for (const candidate of elements.filter((el) => !el.paused && !el.ended && el.captureStream)) {
        const captured = candidate.captureStream!();
        if (captured.getAudioTracks().length > 0) {
            element = candidate;
            stream = captured;
            break;
        }
    }
    if (!element || !stream) {
        // Not an error when the system audio fallback is about to take over; its result replaces this.
        if (!settings.systemAudio) setStatus(`no-audio-track: ${describe(elements)}`);
        return;
    }

    return makeTap(stream, element);
};

const makeTap = (stream: MediaStream, element?: HTMLMediaElement): Tap => {
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = FFT_SIZE;
    analyser.smoothingTimeConstant = 0.6;
    const source = context.createMediaStreamSource(stream);
    source.connect(analyser); // Not connected to the destination: this is only listened to
    void context.resume();

    return {
        context,
        analyser,
        source,
        element,
        stream,
        bins: new Uint8Array(analyser.frequencyBinCount),
        edges: bandEdges(context.sampleRate, analyser.frequencyBinCount),
    };
};

/** Handed over by `__apiOpenSystemAudio`, which the main process runs with a user gesture. */
let displayStream: MediaStream | undefined;

/** Resolves to "ok", or the browser's error as text: a DOMException does not survive the trip to the main process. */
const openDisplayStream = async (): Promise<string> => {
    try {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        // The capture asks for a video track too; only the audio is wanted.
        for (const track of stream.getVideoTracks()) {
            track.stop();
            stream.removeTrack(track);
        }
        displayStream = stream;
        return "ok";
    } catch (e) {
        const error = e as { name?: string; message?: string };
        return `${error?.name ?? "error"}: ${error?.message ?? String(e)}`;
    }
};

/**
 * Everything the machine is playing (loopback of the default output device), for when TIDAL plays through
 * its native player and the page has no audio to tap. Another output device (a Discord or game device, say)
 * is not part of the default device's mix and so is not heard.
 */
const openSystemTap = async (): Promise<Tap> => {
    displayStream = undefined;
    const result = await requestSystemAudio();
    // Set by openDisplayStream while the main process awaited the page above.
    const stream = displayStream as MediaStream | undefined;
    if (!stream || stream.getAudioTracks().length === 0) throw new Error(`no system audio (${String(result)})`.slice(0, 400));
    return makeTap(stream);
};

/** The tap, reopened when TIDAL has moved to another element or stream (track changes). */
const getTap = (): Tap | undefined => {
    if (tap?.element && (tap.element.paused || tap.element.ended)) closeTap();
    if (tap && (tap.context.state === "closed" || tap.stream.getAudioTracks().every((t) => t.readyState === "ended"))) closeTap();
    // Between tracks the element can have no audio yet: retry twice a second, not every frame.
    if (!tap && !opening && Date.now() >= retryAt) {
        tap = openTap();
        if (!tap && settings.systemAudio) {
            opening = true;
            openSystemTap()
                .then((opened) => {
                    tap = opened;
                    setStatus("ok (system audio)");
                })
                .catch((e) => setStatus(`error (system audio): ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`))
                .finally(() => {
                    opening = false;
                });
        }
        if (!tap) retryAt = Date.now() + RETRY_MS;
    }
    return tap;
};

const readBands = (t: Tap): number[] => {
    t.analyser.getByteFrequencyData(t.bins);
    const bands: number[] = [];
    for (let i = 0; i < SPECTRUM_BANDS; i++) {
        let peak = 0;
        for (let bin = t.edges[i]; bin < t.edges[i + 1]; bin++) peak = Math.max(peak, t.bins[bin]);
        // Gamma < 1 lifts quiet bands so the display isn't dead at normal listening volume.
        bands.push(Math.round((peak / 255) ** 0.8 * 100) / 100);
    }
    return bands;
};

/** Why there is (or is not) a spectrum, as `spectrumStatus`, so a client can tell "off" from "can't read the audio". */
const setStatus = (status: string) => {
    if (status === lastStatus) return;
    lastStatus = status;
    updateFields({ spectrumStatus: status });
};

/** Send `spectrum`, skipping repeats so silence and pauses don't keep the socket busy. */
const send = (spectrum: number[]) => {
    const key = spectrum.join(",");
    if (key === lastSent) return;
    lastSent = key;
    updateFields({ spectrum });
};

const tick = () => {
    if (!settings.spectrum || !PlayState.playing) {
        closeTap();
        setStatus(settings.spectrum ? "idle" : "off");
        send([]);
        return;
    }
    try {
        const t = getTap();
        if (t?.element) setStatus("ok");
        send(t ? readBands(t) : []);
    } catch (e) {
        closeTap();
        retryAt = Date.now() + RETRY_MS;
        setStatus(`error: ${e instanceof Error ? e.message : String(e)}`);
        send([]);
    }
};

/**
 * Publish the audio spectrum (`spectrum`: 32 values from 0 to 1, low to high frequency) at ~30Hz while
 * playing. `[]` means there is no spectrum, and `spectrumStatus` says why ("off", "idle",
 * "no-media-element" when TIDAL plays through its native player, "no-audio-track", "error: ...").
 * Turning the setting off releases the audio tap straight away.
 */
export const startSpectrum = (unloads: Set<LunaUnload>) => {
    window.__apiOpenSystemAudio = openDisplayStream;
    unloads.add(() => {
        delete window.__apiOpenSystemAudio;
    });
    safeInterval(unloads, tick, 1000 / FPS);
    unloads.add(closeTap);
};
