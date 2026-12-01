// SPDX-License-Identifier: MIT
// ============================================================================
// dsh-voice-scribe — host-side LOCAL offline ASR (SenseVoice via sherpa-onnx).
//
// Zero-config & zero-key: the model (~230 MB int8) is downloaded automatically
// on first use from China-reachable mirrors, then recognition runs entirely
// on this machine — no browser speech service, no cloud API, immune to Edge
// regressions / blocked Google / offline networks.
//
// Pipeline: browser decodes its recording to 16 kHz mono float32 PCM and posts
// the raw little-endian bytes (base64). This module feeds sherpa-onnx
// directly — no WAV container, no ffmpeg, no re-encode on the host.
// ============================================================================

import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { stat, lstat, mkdir, rename, unlink, readdir, open } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { runWithSignal } from "./host-utils.js";

const require = createRequire(import.meta.url);

/** sherpa-onnx wants 16 kHz mono. */
export const TARGET_SAMPLE_RATE = 16000;

/** Default model dir: $DSH_HOME/voice/sensevoice, fallback ~/.dsh/voice/sensevoice. */
export function modelDir() {
	const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), ".dsh");
	return join(home, "voice", "sensevoice");
}

export function modelFiles(dir = modelDir()) {
	return {
		model: join(dir, "model.int8.onnx"),
		tokens: join(dir, "tokens.txt")
	};
}

/** Actual sizes of the pinned artifacts. Loose floors trusted a 160 MB
 * truncated model forever even though the upstream artifact is 239 MB. */
export const MIN_MODEL_BYTES = 239233841;
export const MIN_TOKENS_BYTES = 315894;

export async function modelReady(dir = modelDir(), minModelBytes = MIN_MODEL_BYTES, minTokensBytes = MIN_TOKENS_BYTES) {
	const { model, tokens } = modelFiles(dir);
	try {
		const [ms, ts] = await Promise.all([stat(model), stat(tokens)]);
		return ms.isFile() && ts.isFile() && ms.size >= minModelBytes && ts.size >= minTokensBytes
			&& (minModelBytes !== MIN_MODEL_BYTES || ms.size === MIN_MODEL_BYTES)
			&& (minTokensBytes !== MIN_TOKENS_BYTES || ts.size === MIN_TOKENS_BYTES);
	} catch {
		return false;
	}
}

// ── model download (mirrors, progress, atomic) ─────────────────────────────

const MODEL_BASE = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";
// Pin both mirrors to the same immutable upstream revision. These SHA-256
// digests are from the upstream LFS model metadata and tokens.txt at this
// revision, so an HTTP 200 HTML page or a corrupted mirror cannot be installed.
const MODEL_REVISION = "2365baeacb507f821a0c8120fcee3d484dba7a07";
const MODEL_DOWNLOAD_FILES = {
	"tokens.txt": { minBytes: 315894, maxBytes: 315894, sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc" },
	"model.int8.onnx": { minBytes: 239233841, maxBytes: 239233841, sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51" }
};
/** File-based mirrors (model.int8.onnx + tokens.txt). hf-mirror.com is the
 *  China-friendly HF mirror and is verified reachable on mainland networks. */
const MODEL_MIRRORS = [
	"https://hf-mirror.com/" + MODEL_BASE + "/resolve/" + MODEL_REVISION,
	"https://huggingface.co/" + MODEL_BASE + "/resolve/" + MODEL_REVISION
];

const MODEL_DOWNLOAD_IDLE_MS = 60_000;
const downloadNames = Object.keys(MODEL_DOWNLOAD_FILES);
let downloadController = null;

/** Download state exposed via /voice-input/local-status. */
const downloadState = {
	running: false,
	cancelled: false,
	error: "",
	progress: { file: "", done: 0, total: 0 }
};

export function getDownloadState() {
	return { ...downloadState, progress: { ...downloadState.progress } };
}

export function cancelModelDownload() {
	if (!downloadController) return false;
	downloadState.cancelled = true;
	downloadController.abort();
	return true;
}

async function modelFileReady(path, spec) {
	try {
		const info = await stat(path);
		return info.isFile() && info.size >= spec.minBytes && info.size <= spec.maxBytes;
	} catch {
		return false;
	}
}

async function partialSize(path, maxBytes) {
	try {
		const info = await lstat(path);
		if (info.isFile() && info.size <= maxBytes) return info.size;
		await unlink(path);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	return 0;
}

function responseRange(res, offset, spec) {
	const encoding = res.headers.get("content-encoding");
	if (encoding && encoding.toLowerCase() !== "identity") throw new Error("unexpected download content encoding");
	const lengthHeader = res.headers.get("content-length");
	const length = lengthHeader ? Number(lengthHeader) : null;
	if (length !== null && (!Number.isSafeInteger(length) || length < 0)) throw new Error("invalid download content-length");
	if (length > spec.maxBytes) throw new Error("download exceeds maximum size (" + spec.maxBytes + " bytes)");

	if (res.status === 200) {
		if (length !== null && length < spec.minBytes) throw new Error("download too small (" + length + "/" + spec.minBytes + " bytes)");
		// A mirror that ignores Range sends a complete representation.
		return { start: 0, total: length ?? spec.maxBytes, limit: length ?? spec.maxBytes, expected: length };
	}
	const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
	if (res.status !== 206 || offset === 0 || !range) throw new Error("invalid download content-range");
	const [, start, end, total] = range.map(Number);
	if (start !== offset || !Number.isSafeInteger(end) || end < start || end >= total || total !== spec.maxBytes
		|| (length !== null && length !== end - start + 1)) throw new Error("invalid download content-range");
	return { start, total, limit: end + 1, expected: end + 1 };
}

async function receiveFile(url, part, offset, spec, onProgress, signal, idleTimeoutMs) {
	signal.throwIfAborted();
	const request = new AbortController();
	const abort = () => request.abort(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	// Limit inactivity between bytes. A slow transfer can run as long as it makes progress.
	const idleTimer = setTimeout(() => request.abort(new Error("download stalled")), idleTimeoutMs);
	let reader = null;
	let file = null;
	let complete = false;
	let overflow = false;
	try {
		const headers = { "accept-encoding": "identity" };
		if (offset > 0) headers.range = "bytes=" + offset + "-";
		const res = await runWithSignal(() => fetch(url, { signal: request.signal, headers }), request.signal);
		reader = res.body ? res.body.getReader() : null;
		if (res.status === 416 && offset > 0) return null;
		if (!res.ok) throw new Error("HTTP " + res.status);
		if (!reader) throw new Error("empty download response");

		const range = responseRange(res, offset, spec);
		request.signal.throwIfAborted();
		idleTimer.refresh();
		file = await open(part, range.start === 0 ? "w" : "a", 0o600);
		let done = range.start;
		onProgress(done, range.total);
		for (;;) {
			const chunk = await runWithSignal(() => reader.read(), request.signal);
			if (chunk.done) break;
			if (!chunk.value?.byteLength) continue;
			if (chunk.value.byteLength > range.limit - done) {
				overflow = true;
				throw new Error("download exceeds maximum size (" + range.limit + " bytes)");
			}
			idleTimer.refresh();
			await file.writeFile(chunk.value);
			done += chunk.value.byteLength;
			onProgress(done, range.total);
		}
		if (range.expected !== null && done !== range.expected) {
			throw new Error("truncated download (" + done + "/" + range.expected + " bytes)");
		}
		if (done < spec.minBytes) throw new Error("download too small (" + done + "/" + spec.minBytes + " bytes)");
		complete = true;
		return done;
	} finally {
		clearTimeout(idleTimer);
		signal.removeEventListener("abort", abort);
		if (!complete) {
			request.abort();
			if (reader) void reader.cancel().catch(() => {});
		}
		if (file) await file.close();
		if (overflow) await unlink(part);
	}
}

async function installPartial(part, target, spec, signal) {
	if (spec.sha256) {
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(part, { signal })) hash.update(chunk);
		if (hash.digest("hex") !== spec.sha256) {
			await unlink(part);
			return false;
		}
	}
	signal.throwIfAborted();
	await rename(part, target);
	return true;
}

async function downloadFile(mirrors, filename, targetDir, spec, onProgress, signal, idleTimeoutMs) {
	const target = join(targetDir, filename);
	const part = target + ".part";
	// A pinned checksum verifies bytes resumed across requests and across mirrors.
	const resumable = Boolean(spec.sha256) && spec.minBytes === spec.maxBytes;
	const errors = [];
	for (const mirror of mirrors) {
		signal.throwIfAborted();
		let offset = await partialSize(part, resumable ? spec.maxBytes : 0);
		if (offset === spec.maxBytes) {
			if (await installPartial(part, target, spec, signal)) {
				onProgress(offset, offset);
				return;
			}
			offset = 0;
		}
		for (;;) {
			onProgress(offset, spec.maxBytes);
			try {
				const done = await receiveFile(mirror + "/" + filename, part, offset, spec, onProgress, signal, idleTimeoutMs);
				if (done !== null && await installPartial(part, target, spec, signal)) {
					onProgress(done, done);
					return;
				}
				// Retry a stale range or corrupted prefix with a full request.
				if (offset === 0) throw new Error("download SHA-256 mismatch");
				offset = 0;
			} catch (error) {
				if (!resumable) await unlink(part).catch(() => {});
				signal.throwIfAborted();
				errors.push(mirror + ": " + error.message);
				break;
			}
		}
	}
	throw new Error("download failed: " + errors.join("; "));
}

/** Remove artifacts from older builds that renamed failures to .part.fail. */
export async function cleanStaleParts(dir = modelDir()) {
	let removed = 0;
	const entries = await readdir(dir).catch(() => []);
	for (const entry of entries) {
		if (!entry.endsWith(".part.fail")) continue;
		try {
			await unlink(join(dir, entry));
			removed++;
		} catch { /* locked or already gone */ }
	}
	return removed;
}

/** Start or resume the background model download. */
export async function startModelDownload(dir = modelDir(), mirrors = MODEL_MIRRORS, options = {}) {
	// Overrides are for deterministic fixtures. The route always uses the pinned defaults.
	const files = options.files || MODEL_DOWNLOAD_FILES;
	const idleTimeoutMs = options.idleTimeoutMs ?? MODEL_DOWNLOAD_IDLE_MS;
	for (const name of downloadNames) {
		const spec = files[name];
		if (!spec || !Number.isSafeInteger(spec.minBytes) || !Number.isSafeInteger(spec.maxBytes) || spec.minBytes < 1 || spec.maxBytes < spec.minBytes || (spec.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(spec.sha256))) {
			throw new TypeError("invalid model download file specification: " + name);
		}
	}
	if (downloadController) return { ok: true, started: false, reason: "running" };

	// Claim before the readiness probe so concurrent callers share one writer.
	downloadController = new AbortController();
	const { signal } = downloadController;
	downloadState.running = true;
	downloadState.cancelled = false;
	downloadState.error = "";
	downloadState.progress = { file: "", done: 0, total: 0 };
	const finish = () => {
		downloadState.running = false;
		downloadController = null;
	};
	const ready = await Promise.all(downloadNames.map((name) => modelFileReady(join(dir, name), files[name])));
	if (signal.aborted || ready.every(Boolean)) {
		finish();
		return { ok: true, started: false, reason: signal.aborted ? "cancelled" : "ready" };
	}

	void (async () => {
		try {
			await mkdir(dir, { recursive: true });
			await cleanStaleParts(dir);
			for (const [index, name] of downloadNames.entries()) {
				if (ready[index]) continue;
				await downloadFile(mirrors, name, dir, files[name], (done, total) => {
					downloadState.progress = { file: name, done, total };
				}, signal, idleTimeoutMs);
			}
		} catch (error) {
			if (!signal.aborted) downloadState.error = error.message;
		} finally {
			finish();
		}
	})();
	return { ok: true, started: true };
}

// ── recognizer (sherpa-onnx, singleton + serialized decode) ────────────────

let recognizer = null;
let recognizerDir = null;
/** In-flight load memo: concurrent transcriptions must share ONE load. */
let recognizerLoading = null;
let recognizerGeneration = 0;
let queue = Promise.resolve();
let pendingTranscriptions = 0;
const MAX_PENDING_TRANSCRIPTIONS = 4;
const MAX_AUDIO_SECONDS = 600;

async function loadRecognizer(dir) {
	let sherpa;
	try {
		sherpa = require("sherpa-onnx-node");
	} catch (cause) {
		// sherpa-onnx-node is an OPTIONAL dependency: it ships native binaries
		// and has no prebuild for every platform. Only the LOCAL engine needs
		// it — cloud ASR and Web Speech work fine without it — so a missing
		// module must surface as a clear, actionable message instead of an
		// opaque MODULE_NOT_FOUND stack.
		const error = new Error("本地离线识别不可用：sherpa-onnx-node 未安装，或当前平台没有预编译产物。请在设置中改用云端 ASR 或浏览器 Web Speech。");
		error.code = "local-engine-unavailable";
		error.cause = cause;
		throw error;
	}
	const { OfflineRecognizer } = sherpa;
	const { model, tokens } = modelFiles(dir);
	return new OfflineRecognizer({
		modelConfig: {
			senseVoice: { model, language: "auto", useInverseTextNormalization: 1 },
			tokens,
			provider: "cpu",
			numThreads: 4
		},
		featConfig: { sampleRate: TARGET_SAMPLE_RATE, featureDim: 80 }
	});
}

/**
 * Get (or lazily load) the recognizer singleton. Concurrent callers share a
 * single in-flight load — without the memo, two overlapping transcriptions
 * each constructed an OfflineRecognizer, loading the ~230 MB model TWICE.
 * @param {string} [dir]
 * @param {(dir: string) => Promise<any>} [loader] injectable for tests
 */
export async function ensureRecognizer(dir = modelDir(), loader = loadRecognizer) {
	if (recognizer !== null && recognizerDir === dir) return recognizer;
	if (recognizerLoading !== null) {
		if (recognizerLoading.dir === dir) return recognizerLoading.promise;
		// Never label a recognizer loaded from another DSH_HOME as this
		// directory. Wait for the current load before starting the next one.
		await recognizerLoading.promise.catch(() => {});
		return ensureRecognizer(dir, loader);
	}
	const generation = recognizerGeneration;
	const loading = { dir, promise: null };
	loading.promise = (async () => {
		if (!(await modelReady(dir))) {
			const error = new Error("SenseVoice 模型未就绪（首次使用会自动下载，或调用 local-download）");
			error.code = "model-not-ready";
			throw error;
		}
		const rec = await loader(dir);
		// disposeRecognizer may invalidate an in-flight load. Its original
		// callers can still finish, but it must not repopulate the singleton.
		if (generation === recognizerGeneration && recognizerLoading === loading) {
			recognizer = rec;
			recognizerDir = dir;
		}
		return rec;
	})().finally(() => {
		if (recognizerLoading === loading) recognizerLoading = null;
	});
	recognizerLoading = loading;
	return loading.promise;
}

/** Strip SenseVoice's leading metadata tokens (<|zh|><|NEUTRAL|>…). */
export function cleanupSenseVoiceText(text) {
	if (typeof text !== "string") return "";
	return text.replace(/<\|[^|]*\|>/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Transcribe 16 kHz mono float32 samples. Decodes are serialized — the
 * sherpa-onnx handle is not thread-safe.
 * @param {Float32Array} samples
 * @param {number} sampleRate
 * @param {string} [dir]
 * @returns {Promise<string>}
 */
export async function transcribePcm(samples, sampleRate, dir = modelDir(), signal) {
	if (!(samples instanceof Float32Array) || samples.length === 0) {
		return "";
	}
	if (signal && signal.aborted) throw abortedError();
	if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 || samples.length > sampleRate * MAX_AUDIO_SECONDS) {
		throw invalidAudioError("无效的 PCM 采样率或音频时长（最多 10 分钟）");
	}
	for (const sample of samples) if (!Number.isFinite(sample)) throw invalidAudioError("PCM 音频包含无效采样值");
	if (pendingTranscriptions >= MAX_PENDING_TRANSCRIPTIONS) {
		const error = new Error("本地识别繁忙，请稍后重试");
		error.code = "asr-busy";
		throw error;
	}
	pendingTranscriptions++;
	try {
		const rec = await ensureRecognizer(dir);
		const run = async () => {
			// The native API has no cancellation primitive. Check before and
			// after decoding so abandoned queued work does not run, and abandoned
			// in-flight work cannot return a stale transcript to its caller.
			if (signal && signal.aborted) throw abortedError();
			const stream = rec.createStream();
			stream.acceptWaveform({ samples, sampleRate });
			const result = await rec.decodeAsync(stream);
			if (signal && signal.aborted) throw abortedError();
			return result;
		};
		const result = await (queue = queue.then(run, run));
		return cleanupSenseVoiceText(result && typeof result.text === "string" ? result.text : "");
	} finally {
		pendingTranscriptions--;
	}
}

/** Cancellation error for an abandoned request (the host maps it to asr-aborted). */
function abortedError() {
	const error = new Error("已取消");
	error.code = "asr-aborted";
	return error;
}

function invalidAudioError(message) {
	const error = new Error(message);
	error.code = "invalid-audio";
	return error;
}

/** Decode base64 little-endian f32 PCM bytes into a Float32Array. */
export function base64ToFloat32(base64) {
	if (typeof base64 !== "string" || base64 === "") return new Float32Array(0);
	// Buffer.from(base64) otherwise silently ignores invalid bytes, missing
	// padding and partial samples, passing malformed data to native inference.
	if (base64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(base64)) {
		throw invalidAudioError("无效的 PCM base64 编码");
	}
	const buf = Buffer.from(base64, "base64");
	if (buf.toString("base64") !== base64 || buf.byteLength % 4 !== 0) throw invalidAudioError("PCM 音频字节不完整");
	// PCM is explicitly little endian, independent of the host architecture.
	const samples = new Float32Array(buf.byteLength / 4);
	for (let i = 0; i < samples.length; i++) {
		const value = buf.readFloatLE(i * 4);
		if (!Number.isFinite(value)) throw invalidAudioError("PCM 音频包含无效采样值");
		samples[i] = value;
	}
	return samples;
}

/** For tests: drop the singleton so a fresh recognizer can be built. */
export function disposeRecognizer() {
	recognizerGeneration++;
	recognizer = null;
	recognizerDir = null;
	recognizerLoading = null;
}
