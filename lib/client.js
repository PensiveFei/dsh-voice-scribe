// SPDX-License-Identifier: MIT
// dsh-voice-scribe — browser half (client plugin bundle).
//
// Loaded by dsh-client-modules at /plugins/dsh-voice-scribe/client.js (the
// route is derived from the PACKAGE NAME, which must match the id below) and
// executed through the vendored cordis Loader's lazy-CJS module table
// (window.__ModuleLoader__.load). The factory body is plain CJS with
// require() resolved against the shell's module table — the same shape the
// shipped ui-* packages' tsdown bundles emit.
//
// Interaction: tap Alt (or Alt+Space, configurable) to start recording, tap
// again to stop and transcribe. The transcript is inserted at the composer
// textarea's cursor, preserving the existing draft. Optional polish re-runs
// the text through the DSH-configured LLM (host route /voice-input/polish).
//
// Privacy: audio is sent to the host route /voice-input/transcribe which
// forwards it to the configured ASR endpoint. The ASR API key lives only in
// the host settings file — the browser never sees it.

window.__ModuleLoader__.load({
	id: "dsh-voice-scribe",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react_jsx_runtime = require("react/jsx-runtime");
		let _react = require("react");

		//#region constants & settings
		/** localStorage keys (same-origin persistence, mirrors dsh-dream-skin). */
		const SETTINGS_KEY = "dsh-voice-input:settings";
		const ENGINE_KEY = "dsh-voice-input:engine";
		const HOTKEY_KEY = "dsh-voice-input:hotkey";
		const POLISH_KEY = "dsh-voice-input:polish";
		const POLISH_MODEL_KEY = "dsh-voice-input:polish-model";
		const LANGUAGE_KEY = "dsh-voice-input:language";
		/** Trigger mode: "tap" = press to toggle, "hold" = push-to-talk. */
		const MODE_KEY = "dsh-voice-input:mode";
		const MODES = ["tap", "hold"];
		/**
		 * Capture device: "" = let the browser resolve the default, otherwise a
		 * MediaDeviceInfo.deviceId. A device-less getUserMedia({audio:true}) is
		 * answered by the BROWSER's own picker (Chrome: the site's microphone
		 * choice, else its profile-level device ranking), which can differ from the
		 * OS default and can land on a silent virtual device — the pill still says
		 * "录音中", the level meter stays flat and nothing is transcribed.
		 */
		const DEVICE_KEY = "dsh-voice-input:device";
		/** Peak |sample| below which a take counts as silence (0..1 scale). */
		const SILENT_PEAK_THRESHOLD = 0.005;
		/** v0.2 migration marker: pre-0.2.0 persisted the old "web-speech"
		 *  default; upgraders must land on the new "auto" default instead. */
		const ENGINE_MIGRATED_KEY = "dsh-voice-input:engine-migrated-v2";
		/** Default ASR settings (mirror the host defaults; the key is never here). */
		const DEFAULT_ASR_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
		const DEFAULT_ASR_MODEL = "whisper-large-v3";
		/** Hotkeys: "alt" (single tap) or "alt-space" (fallback when the browser eats Alt). */
		const HOTKEYS = ["alt", "alt-space"];
		/** Custom hotkey storage prefix: "custom:<combo>" for chords such as
		 *  "ctrl+alt+j", "f8" and "alt+space". */
		const CUSTOM_HOTKEY_PREFIX = "custom:";
		/** API prefix (must match lib/index.js). */
		const API_PREFIX = "/voice-input";
		/** Debounce so a quick double-tap of Alt does not toggle twice. */
		const HOTKEY_DEBOUNCE_MS = 250;
		/** How long to wait for SpeechRecognition.onend after stop() before giving */
		/** up on it and finishing the transcript ourselves. */
		const WS_STOP_WATCHDOG_MS = 12_000;
		const RECORDER_STOP_WATCHDOG_MS = 12_000;
		const HOTWORDS_TIMEOUT_MS = 5_000;
		const LOCAL_STATUS_POLL_MS = 3_000;
		const LOCAL_DOWNLOAD_COMMAND_TIMEOUT_MS = 10_000;
		let statusTranslate = (key, params) => key;
		function statusText(key, params) {
			return statusTranslate(key, params);
		}
		//#endregion

		//#region host API helpers
		/** Timeout for one host call (audio transcribe can legitimately take a while). */
		const HOST_CALL_TIMEOUT_MS = 75_000;
		/** Local CPU inference runs ~0.3× realtime: a max-size (~4.7 min) recording
		 *  needs ~90 s, so the generic 75 s cap could cut a valid decode short. */
		const LOCAL_TRANSCRIBE_TIMEOUT_MS = 180_000;
		/** The LOCAL engine uploads RAW 16 kHz float32 PCM (4 bytes/sample):
		 *  past ~4.7 min the request body exceeds the host's 24 MB cap and the
		 *  transcription fails with 413 mid-flow. Auto-stop just under that so
		 *  a long dictation ends cleanly instead. */
		const LOCAL_MAX_RECORDING_MS = 260_000;
		/** Cloud engines upload COMPRESSED audio (webm/ogg) — the 10 min cap is
		 *  a memory bound, not a hard transport limit. */
		const CLOUD_MAX_RECORDING_MS = 600_000;
		/** Host-side timeout for ONE cloud ASR provider (mirrors host-utils). */
		const ASR_PROVIDER_TIMEOUT_MS = 60_000;
		const hostControllers = new Set();

		async function hostCall(body, timeoutMs) {
			const controller = new AbortController();
			hostControllers.add(controller);
			const timer = setTimeout(() => controller.abort(), timeoutMs || HOST_CALL_TIMEOUT_MS);
			try {
				const res = await fetch(API_PREFIX, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
					signal: controller.signal
				});
				let data = null;
				try { data = await res.json(); } catch { /* non-JSON */ }
				return data;
			} catch (error) {
				if (error && error.name === "AbortError") {
					const timeout = new Error("host call timed out");
					timeout.code = "host-timeout";
					throw timeout;
				}
				throw error;
			} finally {
				clearTimeout(timer);
				hostControllers.delete(controller);
			}
		}

		/**
		 * Transcribe and return { ok, text?, error? } — the caller needs the
		 * host's error code/message (asr-key-missing, asr-timeout, 401…), not
		 * just a boolean, so the status bar can show the real cause.
		 */
		async function transcribe(audioBase64, mimeType, language) {
			try {
				// The host tries its provider chain SEQUENTIALLY at up to 60 s each, so a
			// fixed 75 s client cap aborted a chain the user configured on purpose
			// (and the abort then killed the in-flight provider).
			const timeoutMs = HOST_CALL_TIMEOUT_MS + ASR_PROVIDER_TIMEOUT_MS * (hostProviderCount - 1);
			const data = await hostCall({ action: "transcribe", audio: audioBase64, mimeType, language: language || "" }, timeoutMs);
				if (data && data.ok === true && typeof data.text === "string") return { ok: true, text: data.text };
				const msg = data && data.error && typeof data.error.message === "string" ? data.error.message : statusText("status.transcribeFailed");
				return { ok: false, error: msg };
			} catch (error) {
				return { ok: false, error: error && error.code === "host-timeout" ? statusText("status.timeout") : (error && error.message ? error.message : statusText("status.transcribeFailed")) };
			}
		}

		async function polish(text, provider, model) {
			try {
				const data = await hostCall({ action: "polish", text, provider, model });
				// Never lose the transcript: only accept a real polished string.
				return data && data.ok === true && typeof data.text === "string" && data.text.trim() !== "" ? data.text : text;
			} catch {
				// Host unreachable / aborted — keep the raw transcript.
				return text;
			}
		}

		async function applyWebSpeechHotwords(text) {
			try {
				const data = await hostCall({ action: "apply-hotwords", text }, HOTWORDS_TIMEOUT_MS);
				if (data && data.ok === true && typeof data.text === "string") return data.text;
			} catch { /* keep the browser transcript if the host is unavailable */ }
			return text;
		}

		async function listModels() {
			const data = await hostCall({ action: "list-models" });
			return data && data.ok === true && Array.isArray(data.value) ? data.value : [];
		}

		async function fetchSettings() {
			const data = await hostCall({ action: "get-settings" });
			return data && data.ok === true && data.value ? data.value : null;
		}

		async function saveSettings(patch) {
			const data = await hostCall({ action: "set-settings", patch });
			return data && data.ok === true;
		}
		//#endregion

		//#region settings read/write (localStorage mirror)
		function readJson(key, fallback) {
			try {
				const raw = window.localStorage.getItem(key);
				return raw === null ? fallback : JSON.parse(raw);
			} catch {
				return fallback;
			}
		}
		function writeJson(key, value) {
			try {
				window.localStorage.setItem(key, JSON.stringify(value));
			} catch {
				// storage unavailable
			}
		}

		function readHotkey() {
			const v = readJson(HOTKEY_KEY, "alt");
			return parseHotkey(v) ? v : "alt";
		}
		/** The saved custom chord (canonical string) or null when a preset is active. */
		function readCustomHotkeyCombo() {
			const v = readHotkey();
			if (typeof v === "string" && v.indexOf(CUSTOM_HOTKEY_PREFIX) === 0) return v.slice(CUSTOM_HOTKEY_PREFIX.length);
			return null;
		}
		/** Trigger mode: "tap" (press once to start, again to stop) or
		 *  "hold" (push-to-talk: hold the key, release to transcribe). */
		function readMode() {
			const v = readJson(MODE_KEY, "tap");
			return MODES.indexOf(v) >= 0 ? v : "tap";
		}
		/**
		 * Recognition engine:
		 *   "auto" (default) — use the local SenseVoice engine when its model is
		 *     ready, otherwise Web Speech; on a Web Speech network error, switch
		 *     to local automatically (downloads the model on first use). Zero
		 *     config, zero key, and immune to blocked Google / Edge regressions.
		 *   "web-speech" — browser built-in (Google/Microsoft backend).
		 *   "local" — host-side SenseVoice via sherpa-onnx (offline, private).
		 *   "cloud-asr" — OpenAI-compatible endpoint (requires an API key).
		 */
		function readEngine() {
			// One-time migration (v0.2): the pre-0.2.0 default was "web-speech";
			// upgrading users must get the new "auto" default, otherwise they
			// stay on Web Speech (broken on Edge Stable / blocked Google) with
			// no auto-fallback to the local engine.
			if (readJson(ENGINE_MIGRATED_KEY, false) !== true) {
				writeJson(ENGINE_KEY, "auto");
				writeJson(ENGINE_MIGRATED_KEY, true);
			}
			const v = readJson(ENGINE_KEY, "auto");
			return v === "web-speech" || v === "local" || v === "cloud-asr" || v === "auto" ? v : "auto";
		}

		/** Cached local-model readiness (refreshed at boot and after downloads). */
		let localReady = false;
		/** Cloud ASR providers in the host failover chain (1 = single endpoint). */
		let hostProviderCount = 1;
		/**
		 * Must match MAX_ASR_PROVIDERS in lib/index.js. Rows past that cap are
		 * dropped when saving, and until now the UI happily let the user create
		 * them: the 5th row stayed on screen, reported "已保存", never ran, and
		 * silently disappeared on reload.
		 */
		const MAX_ASR_PROVIDERS = 4;

		/** Remember the host's provider count so the cloud call timeout can scale. */
		function applyHostSettings(value) {
			if (!value || typeof value !== "object") return;
			const count = Array.isArray(value.providers) ? value.providers.length : 0;
			hostProviderCount = Math.max(1, count);
		}

		/** Resolve the effective engine for the next recording. */
		function effectiveEngine() {
			const engine = readEngine();
			if (engine === "auto") return localReady ? "local" : "web-speech";
			return engine;
		}
		function readLanguage() {
			const v = readJson(LANGUAGE_KEY, "");
			return typeof v === "string" ? v : "";
		}
		function readPolishEnabled() {
			return readJson(POLISH_KEY, false) === true;
		}
		function readPolishModel() {
			const v = readJson(POLISH_MODEL_KEY, null);
			return v !== null && typeof v === "object" ? v : null; // { provider, model }
		}
		/** Pinned capture deviceId ("" = whatever the browser resolves). */
		function readDeviceId() {
			const v = readJson(DEVICE_KEY, "");
			return typeof v === "string" ? v : "";
		}
		function writeDeviceId(id) {
			writeJson(DEVICE_KEY, typeof id === "string" ? id : "");
		}
		//#endregion

		//#region capture device (which microphone is actually recording)
		/** Cached enumerateDevices() audioinput entries. Their labels stay EMPTY
		 *  until the microphone was granted at least once, so the settings row must
		 *  never call getUserMedia just to fill them in (that would light the mic
		 *  indicator on a settings page). */
		let audioInputs = [];
		/** Label of the device the current (or last) recording really captured from. */
		let activeDeviceLabel = "";
		/**
		 * Peak |sample| seen during the current take (null = "unknown": the meter
		 * never ran, or the take has not started). Reset at every start and only
		 * set to a number once the analyser is live, so the empty-transcript hint
		 * never claims "silence" on the strength of a meter that never ran. It
		 * deliberately survives stopLevelMeter() — the hint is rendered later.
		 */
		let recordingPeak = null;

		/** Constraints for the next getUserMedia call. */
		function audioConstraints() {
			const id = readDeviceId();
			// "exact" is deliberate: a pinned device must never silently degrade to
			// the browser default — that degradation IS the failure this setting
			// exists to fix. A device that disappeared raises OverconstrainedError,
			// which startRecordingInner answers with a notice and a fall-back.
			return id ? { audio: { deviceId: { exact: id } } } : { audio: true };
		}

		/** Refresh the cached audioinput list (best-effort, never throws). */
		async function refreshAudioInputs() {
			try {
				const md = navigator.mediaDevices;
				if (!md || typeof md.enumerateDevices !== "function") return audioInputs;
				const all = await md.enumerateDevices();
				audioInputs = (Array.isArray(all) ? all : []).filter((d) => d && d.kind === "audioinput");
			} catch { /* the device list is UI decoration — never fatal */ }
			return audioInputs;
		}

		/** Remember the track we actually got. Returns its label ("" when unknown). */
		function describeStream(mediaStream) {
			try {
				const tracks = mediaStream && mediaStream.getAudioTracks ? mediaStream.getAudioTracks() : null;
				const track = tracks && tracks.length ? tracks[0] : null;
				if (!track) { activeDeviceLabel = ""; return ""; }
				let label = typeof track.label === "string" ? track.label : "";
				if (!label && typeof track.getSettings === "function") {
					const settings = track.getSettings();
					const id = settings && settings.deviceId;
					for (let i = 0; i < audioInputs.length; i++) {
						if (audioInputs[i].deviceId === id) { label = audioInputs[i].label || ""; break; }
					}
				}
				activeDeviceLabel = label;
				return label;
			} catch {
				activeDeviceLabel = "";
				return "";
			}
		}

		/** Short form of a device label for the narrow status pill. */
		function shortDeviceLabel(label) {
			const s = typeof label === "string" ? label.trim() : "";
			if (s.length <= 22) return s;
			return s.slice(0, 21) + "…";
		}

		/**
		 * Hint appended to an empty transcript: "we captured silence" and "the
		 * recogniser missed the speech" need opposite fixes, and the level meter
		 * already knows which one happened.
		 * @param {number|null} peak - peak |sample| of the take, null when unknown.
		 */
		function silenceHint(peak) {
			if (typeof peak !== "number") return "";
			return peak < SILENT_PEAK_THRESHOLD
				? statusText("status.silenceHint")
				: "";
		}
		//#endregion

		//#region composer DOM helpers + draft channel
		/**
		 * DraftChannel: where the transcript goes.
		 *  - Preferred: the composer slot's inputActions.setDraft (injected by
		 *    the MicrophoneButton slot — realtime, cursor-aware, no DOM query).
		 *  - Fallback: direct textarea manipulation (hotkey path when the slot
		 *    has not mounted yet, or older DSH shells without the slot).
		 * The recorder code only talks to setDraftText(text) / draftText() —
		 * it never cares which backend is live.
		 */
		let draftChannel = null;
		let draftOwner = null;

		// Older shells have no session ID. Pin the actual channel/editor and
		// route instead of inferring ownership from matching draft text.
		function composerKey() {
			return draftChannel ? (draftChannel.sessionId ?? draftChannel.owner ?? draftChannel) : findComposerEditor();
		}

		function captureOwner() {
			return { key: composerKey(), route: window.location?.href, changed: false };
		}

		function ownsDraft() {
			if (!draftOwner || draftOwner.changed) return false;
			if (draftOwner.key !== composerKey() || draftOwner.route !== window.location?.href) {
				draftOwner.changed = true;
				return false;
			}
			return true;
		}

		/** Called by the MicrophoneButton slot when it mounts. */
		function setDraftChannel(channel) {
			draftChannel = channel;
			// React may release and immediately re-adopt the same session.
			if (channel && draftOwner) {
				const sameOwner = ownsDraft();
				if (!sameOwner && startPending) cancelMicWait();
			}
		}

		function draftText() {
			if (draftChannel && typeof draftChannel.getDraft === "function") {
				try { return draftChannel.getDraft(); } catch {
					if (draftOwner) draftOwner.changed = true;
					return "";
				}
			}
			const editor = findComposerEditor();
			return editor ? readEditorText(editor) : "";
		}

		/** Write the full next draft (slot setDraft preferred, DOM editor fallback). */
		function setDraftText(text) {
			if (draftChannel && typeof draftChannel.setDraft === "function") {
				try { draftChannel.setDraft(text); return true; } catch { return false; }
			}
			const editor = findComposerEditor();
			if (!editor) return false;
			return writeEditorText(editor, text);
		}

		/**
		 * Find the composer editor. DSH up to 0.1.1 rendered a <textarea>;
		 * 0.1.2 replaced it with a Lexical contenteditable div inside the same
		 * [data-composer-card] container — both shapes are supported here.
		 * CSS class names are hashed DSH classes and must never be matched.
		 */
		function findComposerEditor() {
			// Primary: the editor inside the composer card (textarea on old DSH).
			const card = document.querySelector('[data-composer-card="true"]') || document.querySelector("[data-composer-card]");
			if (card) {
				const ta = card.querySelector("textarea");
				if (ta) return ta;
				const ce = card.querySelector('[contenteditable="true"]');
				if (ce) return ce;
			}
			// Fallback: any visible textarea that is not a settings input.
			const candidates = Array.from(document.querySelectorAll("textarea"));
			const visible = candidates.filter((el) => {
				if (el.readOnly || el.disabled) return false;
				// Never grab OUR OWN settings textarea (polish prompt) — the
				// transcript must not land inside the settings page.
				if (el.closest('[data-voice-scribe-setting="1"]')) return false;
				const r = el.getBoundingClientRect();
				return r.width > 100 && r.height > 20 && el.offsetParent !== null;
			});
			// Prefer the one inside a composer-ish region.
			const composer = visible.find((el) => {
				const html = el.closest("[data-composer-card]") !== null || /composer/i.test((el.parentElement && el.parentElement.className) || "");
				return html;
			});
			return composer || visible[visible.length - 1] || null;
		}

		/** Read the editor's text (textarea value, or the contenteditable projection). */
		function readEditorText(editor) {
			if (!editor) return "";
			if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") return editor.value || "";
			// contenteditable: innerText keeps line breaks; drop the trailing
			// newline browsers add for a final empty block.
			const text = typeof editor.innerText === "string" && editor.innerText !== "" ? editor.innerText : (editor.textContent || "");
			return text.replace(/\n+$/, "");
		}

		/** Replace the editor's whole content (textarea or contenteditable). */
		function writeEditorText(editor, text) {
			if (!editor) return false;
			if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
				editor.value = text;
				editor.dispatchEvent(new Event("input", { bubbles: true }));
				editor.focus();
				return true;
			}
			try {
				editor.focus();
				const selection = window.getSelection();
				if (selection) {
					const range = document.createRange();
					range.selectNodeContents(editor);
					selection.removeAllRanges();
					selection.addRange(range);
				}
				// execCommand drives the editor's own beforeinput/input pipeline (Lexical
				// listens there), so the editor model stays in sync with the DOM.
				if (typeof document.execCommand === "function") {
					const done = text === "" ? document.execCommand("delete", false) : document.execCommand("insertText", false, text);
					if (done) return true;
				}
			} catch { /* fall through */ }
			try {
				editor.textContent = text;
				editor.dispatchEvent(new Event("input", { bubbles: true }));
				return true;
			} catch { return false; }
		}

		/** Insert text at the editor's cursor (textarea: setRangeText; contenteditable: insertText). */
		function insertIntoComposer(editor, text) {
			if (!editor || !text) return false;
			if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
				try {
					const before = editor.value;
					const start = editor.selectionStart != null ? editor.selectionStart : before.length;
					const end = editor.selectionEnd != null ? editor.selectionEnd : before.length;
					const sep = before.length > 0 && start > 0 && !/\s$/.test(before.slice(0, start)) ? " " : "";
					editor.setRangeText(sep + text, start, end, "end");
					editor.dispatchEvent(new Event("input", { bubbles: true }));
					editor.focus();
					return true;
				} catch { return false; }
			}
			try {
				const selection = window.getSelection();
				const caretInside = selection && selection.rangeCount > 0 && editor.contains(selection.getRangeAt(0).startContainer);
				editor.focus();
				if (!caretInside && selection) {
					const range = document.createRange();
					range.selectNodeContents(editor);
					range.collapse(false);
					selection.removeAllRanges();
					selection.addRange(range);
				}
				const before = readEditorText(editor);
				const sep = before !== "" && !/\s$/.test(before) ? " " : "";
				if (typeof document.execCommand === "function" && document.execCommand("insertText", false, sep + text)) return true;
			} catch { /* fall through */ }
			const current = readEditorText(editor);
			return writeEditorText(editor, current === "" || /\s$/.test(current) ? current + text : current + " " + text);
		}

		//#endregion

		//#region recorder: Web Speech (browser built-in, zero config / zero key)
		/**
		 * Web Speech API (SpeechRecognition): Chrome/Edge built-in, no API key,
		 * audio handled by the browser. Start/stop maps exactly to our tap-Alt
		 * interaction. This is the default engine so the plugin works out of
		 * the box for users whose only credential is the DeepSeek API key
		 * (a text-model key cannot transcribe audio).
		 */
		const SpeechRecognitionCtor = typeof window !== "undefined"
			? (window.SpeechRecognition || window.webkitSpeechRecognition)
			: undefined;
		let recognition = null;
		let wsRecording = false;
		let wsFinalText = "";
		/** Draft snapshot when Web Speech recording began — interim results layer on top. */
		let wsDraftBase = "";
		/** Ignore events from recognizers which have already ended or timed out. */
		let wsTake = 0;

		function webSpeechSupported() {
			return typeof SpeechRecognitionCtor !== "undefined";
		}

		/**
		 * Append one recognized segment to the accumulated transcript. Chrome/Edge
		 * normally include the separating space in the segment itself, but not
		 * always — and gluing two English finals yields "helloworld". A space is
		 * added ONLY on an ASCII word boundary, so CJK output (where an inserted
		 * space would be wrong) is never touched either way.
		 */
		function appendSpeechSegment(accumulated, segment) {
			if (accumulated === "" || segment === "") return accumulated + segment;
			const boundary = /[0-9A-Za-z]$/.test(accumulated) && /^[0-9A-Za-z]/.test(segment);
			return accumulated + (boundary ? " " : "") + segment;
		}

		function startWebSpeech() {
			if (wsRecording || recording || startPending || busy) return false;
			if (!webSpeechSupported()) {
					setStatus(statusText("status.webSpeechUnsupported"));
				return false;
			}
			try {
				recognition = new SpeechRecognitionCtor();
				const take = ++wsTake;
				// Baseline for realtime interim transcription: everything the
				// recognizer produces is layered ON TOP of the draft as it was
				// when recording began (never clobber the user's existing draft).
				resetPreviewState();
				wsDraftBase = previewBaseline;
				recognition.continuous = true;
				// interimResults must be ON: with continuous=true, Chrome/Edge only
				// emit final results after a silence pause. If the user taps Alt to
				// stop mid-sentence, stop() drops the un-finalized speech and we'd
				// get an empty transcript. With interim on, onresult keeps the
				// latest hypothesis so we can fall back to it on stop.
				recognition.interimResults = true;
				// "自动" must follow the browser language — hard-coding zh-CN here
				// made every English browser produce Chinese results.
				recognition.lang = readLanguage() || (typeof navigator !== "undefined" && navigator.language ? navigator.language : "zh-CN");
				wsFinalText = "";
				wsLastInterim = "";
				pendingWsStop = false;
				wsError = null;
				discardWsOnEnd = false;
				recognition.onresult = (event) => {
					if (take !== wsTake || !wsRecording) return;
					// The result list contains the complete session. Rebuild both parts:
					// a final sentence and its unfinished tail must survive together.
					wsFinalText = "";
					wsLastInterim = "";
					for (let i = 0; i < event.results.length; i++) {
						const result = event.results[i];
						if (result.isFinal) {
							wsFinalText = appendSpeechSegment(wsFinalText, result[0].transcript);
						} else {
							// Keep the latest interim hypothesis so a mid-sentence
							// stop() can still recover what was spoken.
							wsLastInterim = appendSpeechSegment(wsLastInterim, result[0].transcript);
						}
					}
					// Realtime: stream the latest hypothesis into the composer
					// while the user is still talking (interim is transient —
					// the final transcript replaces it on stop).
					const hypothesis = appendSpeechSegment(wsFinalText, wsLastInterim);
					if (hypothesis) {
						previewText = hypothesis;
						const sep = wsDraftBase && !/\s$/.test(wsDraftBase) ? " " : "";
						writePreviewSpan(wsDraftBase + sep + hypothesis);
					}
				};
				recognition.onerror = (event) => {
					if (take !== wsTake || !wsRecording) return;
					// Record the failure so onend does not overwrite it with a
					// generic "no text" message. "aborted" is our own stop().
					if (event.error === "aborted") return;
					wsError = event.error || "unknown";
					if (event.error === "not-allowed" || event.error === "service-not-allowed") {
						setStatus(statusText("status.permissionDenied"), true);
					} else if (event.error === "no-speech") {
						setStatus(statusText("status.noSpeech"), true);
					} else if (event.error === "network") {
						// The browser's speech backend (Google/Microsoft) is
						// unreachable — common on mainland-China networks and on
						// Edge Stable (known regression). In "auto" mode, switch
						// to the local SenseVoice engine (zero key, offline).
						if (readEngine() === "auto") {
							void autoFallbackToLocal();
						} else {
							setStatus(statusText("status.webSpeechNetwork"), true);
						}
					} else {
						setStatus(statusText("status.recognitionError", { error: event.error }), true);
					}
				};
				recognition.onend = () => {
					if (take !== wsTake) return;
					wsTake++;
					// onend fires after every onresult has been delivered — this is
					// the ONLY safe point to read the final transcript. Reading it
					// right after recognition.stop() races the last results.
					if (wsStopWatchdog !== null) { clearTimeout(wsStopWatchdog); wsStopWatchdog = null; }
					const wasRecording = wsRecording;
					wsRecording = false;
					syncMicState();
					recognition = null;
					if (discardWsOnEnd) {
						// The window lost focus mid-recording (Alt+Tab …) — cancel
						// instead of inserting text the user did not intend for
						// the composer.
						discardWsOnEnd = false;
						rollbackPreview(wsDraftBase);
						setStatus(statusText("status.cancelled"));
						return;
					}
					if (wsError !== null) {
						// A real failure already surfaced the cause — do not replace
						// it with finishWebSpeech's "未识别到文字". Any interim
						// hypothesis streamed into the composer must go away, or a
						// truncated sentence stays there looking final.
						wsError = null;
						rollbackPreview(wsDraftBase);
						recoverPreview();
						return;
					}
					if (wasRecording) {
						void finishWebSpeech();
					} else if (!pendingWsStop) {
						// Unexpected end (silence timeout etc.) — surface it.
					setStatus(statusText("status.noContinuousSpeech"), true);
					}
				};
				recognition.start();
				// Web Speech captures through the browser, so the level meter never runs
				// for it: the peak has to go back to "unknown" here, otherwise a previous
				// silent take would be reported as THIS take's silence.
				recordingPeak = null;
				wsRecording = true;
				syncMicState();
				// Push-to-talk released before the (synchronous) start landed.
				if (holdStopPending) {
					holdStopPending = false;
					stopWebSpeech();
					return true;
				}
				setStatus(statusText("status.recording", { action: readMode() === "hold" ? statusText("status.releaseToStop") : statusText("status.tapToStop") }), true);
				return true;
			} catch (error) {
				wsTake++;
				recognition = null;
				wsRecording = false;
				syncMicState();
				setStatus(statusText("status.recognitionStartFailed", { message: error && error.message ? error.message : statusText("status.unknownError") }));
				return false;
			}
		}

		/** Set when the user tapped Alt to stop; onend consumes it. */
		let pendingWsStop = false;
		/** Non-null when the last recognition ended with an error (onend must not overwrite it). */
		let wsError = null;
		/** Latest interim hypothesis — fallback when stop() drops un-finalized speech. */
		let wsLastInterim = "";
		/**
		 * Stop watchdog. SpeechRecognition.onend is not guaranteed to fire after
		 * stop() (a long-standing Chromium-family flake); without this the pill sat
		 * on "处理中…" forever, wsRecording stayed true, and every later Alt tap
		 * re-entered the same dead stop() until the page was reloaded.
		 */
		let wsStopWatchdog = null;

		/** Apply hotwords and optional polish, then insert the final transcript. */
		async function finishWebSpeech() {
			const lifecycle = clientLifecycle;
			busy = true;
			setStatus(statusText("status.transcribing"), true);
			// Keep finalized speech and its unfinished tail when stopped mid-sentence.
			let text = appendSpeechSegment(wsFinalText, wsLastInterim).trim();
			if (text) text = await applyWebSpeechHotwords(text);
			if (lifecycle !== clientLifecycle) return;
			if (!text.trim()) {
				// Nothing recognised: roll back the realtime interim so the
				// composer is exactly as it was before recording.
				busy = false;
				syncMicState();
				rollbackPreview(wsDraftBase);
				recoverPreview();
				setStatus(statusTranslate("status.empty") + silenceHint(recordingPeak), true);
				return;
			}
			// Optional polish through DSH's configured model.
			const polishEnabled = readPolishEnabled();
			const polishModel = readPolishModel();
			if (polishEnabled && polishModel && polishModel.provider && polishModel.model) {
				setStatus(statusText("status.polishing"), true);
				text = await polish(text, polishModel.provider, polishModel.model);
			}
			if (lifecycle !== clientLifecycle) return;
			busy = false;
			syncMicState();
			if (commitTranscript(wsDraftBase, text)) setStatus(statusText("status.inserted"));
			else recoverFinal(text);
		}

		function stopWebSpeech() {
			if (!wsRecording || !recognition) return;
			if (pendingWsStop) return;
			// Immediate feedback: the user tapped Alt again — show processing
			// right away instead of letting the status pill sit on "录音中".
			if (wsError === null) setStatus(statusText("status.processing"), true);
			pendingWsStop = true;
			const stoppedRecognition = recognition;
			const finishRecognition = stoppedRecognition.onend;
			// Arm the watchdog before stop(): if onend never arrives the user must not
			// be stuck. It stays quiet on the normal path — onend clears it first, and a
			// late events are ignored after this take is retired by the shared end path.
			if (wsStopWatchdog !== null) clearTimeout(wsStopWatchdog);
			wsStopWatchdog = setTimeout(() => {
				wsStopWatchdog = null;
				if (!wsRecording) return;
				finishRecognition();
				try { stoppedRecognition.abort(); } catch { /* already ended */ }
			}, WS_STOP_WATCHDOG_MS);
			try {
				recognition.stop();
			} catch {
				// already stopped — finish anyway
				if (wsStopWatchdog !== null) { clearTimeout(wsStopWatchdog); wsStopWatchdog = null; }
				finishRecognition();
				try { stoppedRecognition.abort(); } catch { /* already ended */ }
			}
		}
		//#endregion

		//#region recorder (MediaRecorder, cloud-asr engine)
		let recorder = null;
		// A late permission result must never touch another attempt's stream.
		let pendingAttempt = null;
		function cancelMicWait(message = statusText("status.cancelled")) {
			if (!pendingAttempt) return;
			clearTimeout(pendingAttempt.timer);
			pendingAttempt = null;
			startPending = false;
			holdActive = holdStopPending = false;
			if (message) setStatus(message);
		}
		let recordingChunks = [];
		let recordingMimeType = "";
		let stream = null;
		let recording = false;
		/** The engine belongs to the take, even if settings change while speaking. */
		let recordingEngine = "cloud-asr";
		let recordingStopping = false;
		/** Disposal invalidates asynchronous completions which still own old drafts. */
		let clientLifecycle = 0;
		/** True while a transcript is being finished/polished (mic button "busy"). */
		let busy = false;
		/** Auto-stop timer for the per-engine recording-length cap. */
		let recordingCapTimer = null;
		let recordingStopWatchdog = null;
		/** Set when the window lost focus while a TAP-mode recording was live —
		 *  the pending stop must DISCARD (roll back, no insert) instead of
		 *  transcribing. Alt+Tab must not leave the mic hot or dump text into
		 *  the composer. */
		let discardWsOnEnd = false;
		let discardOnStop = false;
		/** Draft snapshot when MediaRecorder recording began (realtime preview base). */
		let recDraftBase = "";
		/** Realtime preview timer for the LOCAL engine (3s cadence). */
		let localPreviewTimer = null;
		/**
		 * Synchronous in-flight guard. `recording` only flips true AFTER
		 * getUserMedia resolves, and the permission prompt can sit open for
		 * seconds — far longer than the hotkey debounce. Without this, a second
		 * Alt tap starts a second stream + recorder: the first stream's tracks
		 * are never stopped (microphone stays live) and both recorders push into
		 * the same chunk array, producing a garbled blob.
		 */
		let startPending = false;

		async function startRecording() {
			if (recording || startPending) return false;
			if (wsRecording || busy) return false;
			recordingEngine = effectiveEngine();
			resetPreviewState();
			const attempt = {};
			pendingAttempt = attempt;
			startPending = true;
			setStatus(statusText("status.waitingForMicrophone"), true);
			attempt.timer = setTimeout(() => {
				if (pendingAttempt === attempt) cancelMicWait(statusText("status.microphoneTimeout"));
			}, 30_000);
			try {
				return await startRecordingInner(attempt);
			} finally {
				clearTimeout(attempt.timer);
				if (pendingAttempt === attempt) {
					pendingAttempt = null;
					startPending = false;
				}
			}
		}

		async function startRecordingInner(attempt) {
			let acquired;
			const current = () => pendingAttempt === attempt && ownsDraft();
			if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
				setStatus(statusText("status.microphoneUnsupported"));
				return false;
			}
			// The pinned device makes the choice explicit (see audioConstraints):
			// relying on the browser's own resolution is how a silent virtual
			// microphone ends up recording while everything looks fine.
			const pinnedDevice = readDeviceId();
			let deviceNotice = "";
			try {
				acquired = await navigator.mediaDevices.getUserMedia(audioConstraints());
			} catch (error) {
				if (!current()) {
					if (pendingAttempt === attempt) cancelMicWait();
					return false;
				}
				const errorName = error && error.name ? error.name : "";
				// A pinned device can disappear (unplugged, disabled in the OS, site
				// data cleared): say so and fall back instead of dead-ending the user
				// on a bare "OverconstrainedError".
				if (pinnedDevice && (errorName === "OverconstrainedError" || errorName === "NotFoundError")) {
					writeDeviceId("");
					void refreshAudioInputs();
					try {
						acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
						deviceNotice = statusText("status.microphoneFallback");
					} catch (fallbackError) {
						if (!current()) {
							if (pendingAttempt === attempt) cancelMicWait();
							return false;
						}
						setStatus(statusText("status.microphoneAccessFailed", { error: fallbackError && fallbackError.name ? fallbackError.name : statusText("status.permissionDeniedShort") }));
						return false;
					}
				} else {
					setStatus(statusText("status.microphoneAccessFailed", { error: errorName || statusText("status.permissionDeniedShort") }));
					return false;
				}
			}
			if (!current()) {
				acquired.getTracks().forEach((track) => track.stop());
				if (pendingAttempt === attempt) cancelMicWait();
				return false;
			}
			stream = acquired;
			const liveDeviceLabel = describeStream(stream);
			recordingChunks = [];
			discardOnStop = false;
			recordingStopping = false;
			// Baseline for realtime preview (local engine): recorded text layers
			// on top of the draft as it was when recording began.
			recDraftBase = previewBaseline = draftText();
			clearInterval(localPreviewTimer);
			localPreviewTimer = null;
			const preferred = ["audio/webm", "audio/mp4", "audio/ogg"];
			const mime = preferred.find((m) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) || "";
			recordingMimeType = mime || "audio/webm";
			try {
				recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
				recordingMimeType = recorder.mimeType || recordingMimeType;
			} catch (error) {
				// MediaRecorder construction failed (unsupported mime / platform).
				// Release the microphone — otherwise the stream stays live and
				// the mic indicator never turns off.
				stream.getTracks().forEach((track) => track.stop());
				stream = null;
				stopLevelMeter();
				setStatus(statusText("status.recordingStartFailed", { message: error && error.message ? error.message : statusText("status.mediaRecorderUnavailable") }), true);
				return false;
			}
			const activeRecorder = recorder;
			activeRecorder.ondataavailable = (event) => {
				if (recorder === activeRecorder && event.data && event.data.size > 0) recordingChunks.push(event.data);
			};
			activeRecorder.onstop = () => finishRecorder(activeRecorder);
			// A timeslice is REQUIRED for ondataavailable to fire during the
			// recording: without it the chunk array stayed empty until stop(), so
			// every 3 s preview built an empty blob and silently did nothing.
			// start() throws when the stream died between getUserMedia and here
			// (device unplugged / grabbed by another app) — unguarded, that left the
			// stream live with no recorder, so no onstop would ever release it and the
			// next Alt tap opened a SECOND stream on top of the leaked one.
			try {
				recorder.start(1000);
			} catch (error) {
				stream.getTracks().forEach((track) => track.stop());
				stream = null;
				recorder = null;
				stopLevelMeter();
				setStatus(statusText("status.recordingStartFailed", { message: error && error.message ? error.message : statusText("status.microphoneStopped") }), true);
				return false;
			}
			recording = true;
			syncMicState();
			// Hard cap: the local engine ships RAW PCM (see LOCAL_MAX_RECORDING_MS) —
			// a longer take would blow past the host's body limit and fail with 413.
			const capMs = recordingEngine === "local" ? LOCAL_MAX_RECORDING_MS : CLOUD_MAX_RECORDING_MS;
			recordingCapTimer = setTimeout(() => {
				recordingCapTimer = null;
				if (!recording) return;
				setStatus(statusText("status.maxDurationReached"), true);
				stopRecording();
			}, capMs);
			// Live input level (cosmetic): bars under the status pill while
			// recording. Never fatal — startLevelMeter catches internally.
			recordingPeak = null;
			startLevelMeter(stream);
			// Push-to-talk: the user may release before getUserMedia resolved —
			// stop immediately instead of recording with nobody to stop it.
			if (holdStopPending) {
				holdStopPending = false;
				stopRecording();
				return true;
			}
			// Realtime preview (local engine only): every 3s, transcribe what
			// has been recorded so far and stream the hypothesis into the
			// composer. Cloud/web-speech engines skip this (cost / redundancy).
			if (recordingEngine === "local" && !localPreviewTimer) {
				localPreviewTimer = setInterval(() => { void runLocalPreview(); }, 3000);
			}
			setStatus(deviceNotice + statusText("status.recording", { action: readMode() === "hold" ? statusText("status.releaseToStop") : statusText("status.tapToStop") })
				+ (liveDeviceLabel ? " · " + shortDeviceLabel(liveDeviceLabel) : ""), true);
			return true;
		}

		function finishRecorder(stoppedRecorder) {
			if (recorder !== stoppedRecorder) return;
			clearTimeout(recordingStopWatchdog);
			recordingStopWatchdog = null;
			stoppedRecorder.ondataavailable = stoppedRecorder.onstop = null;
			const blob = new Blob(recordingChunks, { type: recordingMimeType });
			recordingChunks = [];
			void finishRecording(blob);
		}

		async function finishRecording(blob) {
			const lifecycle = clientLifecycle;
			recording = false;
			recordingStopping = false;
			recorder = null;
			if (recordingCapTimer) { clearTimeout(recordingCapTimer); recordingCapTimer = null; }
			clearInterval(localPreviewTimer);
			localPreviewTimer = null;
			stopLevelMeter();
			if (stream) {
				stream.getTracks().forEach((track) => track.stop());
				stream = null;
			}
			if (discardOnStop) {
				// Window lost focus mid-recording (Alt+Tab …) — cancel: roll
				// back any preview and never insert text the user did not
				// intend for the composer.
				discardOnStop = false;
				busy = false;
				syncMicState();
				rollbackPreview(recDraftBase);
				setStatus(statusText("status.cancelled"));
				return;
			}
			if (blob.size < 200) {
				busy = false;
				syncMicState();
				// Too short: roll back the realtime preview so stale text does
				// not stay in the composer as if it were final. Only the local
				// engine writes a preview — rolling back unconditionally would
				// throw away anything the user typed while recording.
				rollbackPreview(recDraftBase);
				recoverPreview();
			setStatus(statusText("status.recordingTooShort"));
				return;
			}
			busy = true;
			syncMicState();
			setStatus(statusText("status.transcribing"), true);
			try {
				let result;
				if (recordingEngine === "local") {
					setStatus(statusText("status.localTranscribing"), true);
					result = await transcribeLocal(blob);
				} else {
					const reader = new FileReader();
					const base64 = await new Promise((resolve, reject) => {
						reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
						reader.onerror = reject;
						reader.readAsDataURL(blob);
					});
					if (lifecycle !== clientLifecycle) return;
					const language = readLanguage();
					result = await transcribe(base64, blob.type || recordingMimeType, language);
				}
				if (lifecycle !== clientLifecycle) return;
				if (!result.ok) {
					rollbackPreview(recDraftBase);
					recoverPreview();
					setStatus(statusText("status.transcribeFailedWithMessage", { message: result.error || statusText("status.checkAsrSettings") }), true);
					return;
				}
				// The LOCAL route answers ok:true with text:"" for silence (SenseVoice
				// returns an empty string rather than an error), and committing that said
				// "✅ 已插入" while inserting nothing — plus a stray trailing space. The
				// cloud route reports asr-empty and Web Speech has its own branch, so this
				// made the same silence an engine-dependent surprise.
				if (typeof result.text !== "string" || result.text.trim() === "") {
					rollbackPreview(recDraftBase);
					recoverPreview();
					setStatus(statusTranslate("status.empty") + silenceHint(recordingPeak), true);
					return;
				}
				let text = result.text;
				// Optional polish through DSH's configured model.
				const polishEnabled = readPolishEnabled();
				const polishModel = readPolishModel();
				if (polishEnabled && polishModel && polishModel.provider && polishModel.model) {
					setStatus(statusText("status.polishing"), true);
					text = await polish(text, polishModel.provider, polishModel.model);
				}
				if (lifecycle !== clientLifecycle) return;
				if (commitTranscript(recDraftBase, text)) setStatus(statusText("status.inserted"));
				else recoverFinal(text);
			} catch (error) {
				if (lifecycle !== clientLifecycle) return;
				rollbackPreview(recDraftBase);
				recoverPreview();
				setStatus(statusText("status.transcribeFailedWithMessage", { message: error && error.message ? error.message : statusText("status.unknownError") }));
			} finally {
				if (lifecycle === clientLifecycle) {
					busy = false;
					syncMicState();
				}
			}
		}

		function stopRecording() {
			if (!recording || !recorder || recordingStopping) return;
			recordingStopping = true;
			busy = true;
			syncMicState();
			setStatus(statusText("status.processing"), true);
			if (recordingCapTimer) { clearTimeout(recordingCapTimer); recordingCapTimer = null; }
			clearInterval(localPreviewTimer);
			localPreviewTimer = null;
			const stoppedRecorder = recorder;
			recordingStopWatchdog = setTimeout(() => finishRecorder(stoppedRecorder), RECORDER_STOP_WATCHDOG_MS);
			try {
				stoppedRecorder.stop();
			} catch {
				finishRecorder(stoppedRecorder);
			}
		}

		//#region recording level meter (Web Audio analyser — cosmetic, never fatal)
		let levelCtx = null;
		let levelAnalyser = null;
		let levelData = null;
		let levelTimer = null;
		let levelEl = null;
		let levelBars = null;
		let levelTimeData = null;

		/** The small 5-bar level indicator (fixed pill under the status pill). */
		function ensureLevelEl() {
			if (levelEl && document.body.contains(levelEl)) return levelEl;
			levelEl = document.createElement("div");
			levelEl.id = "dsh-voice-input-level";
			levelEl.setAttribute("aria-hidden", "true");
			levelEl.style.cssText = [
				"position:fixed",
				"left:50%",
				"top:56px",
				"transform:translateX(-50%)",
				"z-index:99999",
				"display:flex",
				"align-items:flex-end",
				"gap:3px",
				"height:26px",
				"padding:4px 8px",
				"background:rgba(20,20,26,0.92)",
				"border:1px solid rgba(255,255,255,0.14)",
				"border-radius:999px",
				"box-shadow:0 4px 24px rgba(0,0,0,0.35)",
				"pointer-events:none"
			].join(";");
			levelBars = [];
			for (let i = 0; i < 5; i++) {
				const bar = document.createElement("span");
				bar.style.cssText = "display:block;width:4px;height:4px;border-radius:2px;background:#e5484d;transition:height .08s linear";
				levelEl.appendChild(bar);
				levelBars.push(bar);
			}
			document.body.appendChild(levelEl);
			return levelEl;
		}

		/** Sample the analyser and resize the bars (each bar = one slice of the
		 *  lower 2/3 of the spectrum, where voice energy lives). */
		function updateLevelMeter() {
			if (!levelAnalyser || !levelData || !levelEl || !levelBars) return;
			try {
				levelAnalyser.getByteFrequencyData(levelData);
				// Absolute peak (time domain): the bars are relative and smoothed, but
				// "was there ANY sound at all" needs a real number — it is what tells a
				// silent capture apart from a recogniser miss in the empty-transcript hint.
				if (levelTimeData && typeof levelAnalyser.getFloatTimeDomainData === "function") {
					levelAnalyser.getFloatTimeDomainData(levelTimeData);
					for (let i = 0; i < levelTimeData.length; i++) {
						const abs = levelTimeData[i] < 0 ? -levelTimeData[i] : levelTimeData[i];
						if (abs > recordingPeak) recordingPeak = abs;
					}
				}
				const bins = levelData.length;
				for (let i = 0; i < levelBars.length; i++) {
					const start = Math.floor((i / levelBars.length) * bins * 0.66);
					const end = Math.max(start + 1, Math.floor(((i + 1) / levelBars.length) * bins * 0.66));
					let sum = 0;
					for (let j = start; j < end; j++) sum += levelData[j];
					const v = sum / (end - start) / 255;
					const h = 4 + Math.round(Math.min(1, v * 1.8) * 18);
					levelBars[i].style.height = h + "px";
				}
			} catch { /* meter is decoration — keep recording alive */ }
		}

		/** Attach an analyser to the recording stream (best-effort). */
		function startLevelMeter(mediaStream) {
			if (!mediaStream) return;
			try {
				const Ctx = window.AudioContext || window.webkitAudioContext;
				if (!Ctx) return;
				levelCtx = new Ctx();
				const source = levelCtx.createMediaStreamSource(mediaStream);
				levelAnalyser = levelCtx.createAnalyser();
				levelAnalyser.fftSize = 256;
				levelAnalyser.smoothingTimeConstant = 0.7;
				source.connect(levelAnalyser);
				levelData = new Uint8Array(levelAnalyser.frequencyBinCount);
				levelTimeData = typeof levelAnalyser.getFloatTimeDomainData === "function"
					? new Float32Array(levelAnalyser.fftSize)
					: null;
				recordingPeak = 0;
				ensureLevelEl();
				levelTimer = setInterval(updateLevelMeter, 100);
			} catch {
				// The meter is decoration — a failure here must never break recording.
				stopLevelMeter();
			}
		}

		/** Tear the meter down (timer, DOM, audio graph). Safe to call twice. */
		function stopLevelMeter() {
			if (levelTimer) { clearInterval(levelTimer); levelTimer = null; }
			if (levelEl) { levelEl.remove(); levelEl = null; }
			levelBars = null;
			levelAnalyser = null;
			levelData = null;
			levelTimeData = null;
			// recordingPeak deliberately survives: the empty-transcript hint is
			// rendered after the meter was torn down.
			if (levelCtx) {
				try { void levelCtx.close(); } catch { /* already closed */ }
				levelCtx = null;
			}
		}
		//#endregion

		//#region local engine (SenseVoice via host sherpa-onnx — zero key, offline)

		/** Decode a recording blob to 16 kHz mono float32 PCM (browser-side). */
		function blobToPcm16k(blob) {
			return new Promise(async (resolve, reject) => {
				// Hard timeout so a stuck decode can never leave the status pill
				// on "本地离线转写中…" forever.
				// The timeout has to close the context itself: the finally below only
				// runs once the awaited decode settles, and the whole point of this timer
				// is the Edge case where decodeAudioData NEVER calls back — one leaked
				// context per 3 s preview, until the browser's ~6-context budget is gone
				// and both the local engine and the level meter break until a reload.
				let ctx = null;
				const timer = setTimeout(() => {
					if (ctx) { try { ctx.close().catch(() => {}); } catch { /* already closed */ } }
					reject(new Error(statusText("status.audioDecodeTimeout")));
				}, 30000);
				try {
					const Ctx = window.AudioContext || window.webkitAudioContext;
					if (!Ctx) { reject(new Error(statusText("status.audioDecodeUnsupported"))); return; }
					ctx = new Ctx();
					// decodeAudioData takes an ArrayBuffer — passing a Blob is
					// non-standard and can silently never call back in Edge.
					const arrayBuffer = await blob.arrayBuffer();
					const buffer = await ctx.decodeAudioData(arrayBuffer);
					const src = buffer.getChannelData(0);
					const targetRate = 16000;
					let out;
					if (buffer.sampleRate === targetRate) {
						out = new Float32Array(src);
					} else {
						const ratio = buffer.sampleRate / targetRate;
						out = new Float32Array(Math.round(src.length / ratio));
						for (let i = 0; i < out.length; i++) {
							const pos = i * ratio;
							const i0 = Math.floor(pos);
							const i1 = Math.min(i0 + 1, src.length - 1);
							const frac = pos - i0;
							out[i] = src[i0] + (src[i1] - src[i0]) * frac;
						}
					}
					resolve(out);
				} catch (error) {
					reject(error);
				} finally {
					// The failure and timeout paths used to leave the AudioContext open;
					// repeated failed decodes then exhausted the browser's context budget
					// and broke the local engine AND the level meter until a reload.
					clearTimeout(timer);
					if (ctx) ctx.close().catch(() => {});
				}
			});
		}

		/** Float32Array -> little-endian base64 (bytes), for the host route. */
		function f32ToBase64(samples) {
			const bytes = new Uint8Array(samples.length * 4);
			const view = new DataView(bytes.buffer);
			for (let i = 0; i < samples.length; i++) view.setFloat32(i * 4, samples[i], true);
			let binary = "";
			const chunk = 0x8000;
			for (let i = 0; i < bytes.length; i += chunk) {
				binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
			}
			return btoa(binary);
		}

		/** Query the host for local-model status and cache the readiness flag. */
		async function refreshLocalStatus() {
			try {
				const data = await hostCall({ action: "local-status" }, LOCAL_DOWNLOAD_COMMAND_TIMEOUT_MS);
				if (data && data.ok === true && data.value) {
					localReady = data.value.modelReady === true;
					return data.value;
				}
			} catch {
				// host unreachable — keep last known state
			}
			return null;
		}

		/** In-flight ensure promise: a second Alt tap while the model is still
		 *  downloading must join the ongoing poll, not start a duplicate loop
		 *  (an earlier flag was written but never read — it guarded nothing). */
		let localModelPromise = null;

		/** Start or join the model download and poll until it finishes. */
		async function ensureLocalModel() {
			if (localModelPromise) return localModelPromise;
			localModelPromise = ensureLocalModelInner();
			try {
				return await localModelPromise;
			} finally {
				localModelPromise = null;
			}
		}

		async function ensureLocalModelInner() {
			const lifecycle = clientLifecycle;
			try {
				const start = await hostCall({ action: "local-download" }, LOCAL_DOWNLOAD_COMMAND_TIMEOUT_MS);
				if (!start || start.ok !== true) throw new Error(statusText("status.downloadStartFailed"));
				while (lifecycle === clientLifecycle) {
					const status = await refreshLocalStatus();
					if (lifecycle !== clientLifecycle) return false;
					if (status?.modelReady) return true;
					if (status?.cancelled) {
						setStatus(statusText("status.downloadCancelled"));
						return false;
					}
					if (!status?.downloading) throw new Error(status?.error || statusText("status.downloadStatusFailed"));
					await new Promise((resolve) => setTimeout(resolve, LOCAL_STATUS_POLL_MS));
				}
			} catch (error) {
				if (lifecycle === clientLifecycle) setStatus(statusText("status.downloadFailed", { message: error.message }), true);
			}
			return false;
		}

		/** Transcribe a recording blob with the LOCAL engine. */
		async function transcribeLocal(blob) {
			const lifecycle = clientLifecycle;
			try {
				const samples = await blobToPcm16k(blob);
				if (lifecycle !== clientLifecycle) return { ok: false, error: statusText("status.cancelled") };
				if (samples.length === 0) return { ok: false, error: statusText("status.audioDecodeEmpty") };
				const audio = f32ToBase64(samples);
				const data = await hostCall({ action: "local-transcribe", audio, sampleRate: 16000 }, LOCAL_TRANSCRIBE_TIMEOUT_MS);
				if (data && data.ok === true && typeof data.text === "string") return { ok: true, text: data.text };
				const msg = data && data.error && typeof data.error.message === "string" ? data.error.message : statusText("status.localTranscribeFailed");
				return { ok: false, error: msg };
			} catch (error) {
				return { ok: false, error: error && error.message ? error.message : statusText("status.localTranscribeFailed") };
			}
		}

		/** In-flight guard: a slow preview must not stack another request. */
		let localPreviewRunning = false;
		/** Chunks already transcribed by the last preview (tail-only upload). */
		let previewChunkIndex = 0;
		/** Text accumulated from the preview segments (appended to the baseline). */
		let previewText = "";
		let previewBaseline = "";
		/**
		 * The draft written by the latest preview, plus the preceding preview if
		 * the draft channel still reported it after the write.
		 */
		let previewWritten = [];

		// Keep recoverable speech separate from the draft. Never persist it
		// or copy it automatically. Hide the text until the user opens it.
		let recoveryPanel = null;
		function clearRecovery() {
			recoveryPanel?.remove();
			recoveryPanel = null;
		}

		function offerRecovery(text, label) {
			if (!text || !document.body) return;
			if (!recoveryPanel) {
				recoveryPanel = document.createElement("aside");
				recoveryPanel.setAttribute("aria-label", statusText("status.recoveryLabel"));
				recoveryPanel.style.cssText = "position:fixed;bottom:72px;right:16px;z-index:2147483647;width:min(320px,90vw);max-height:45vh;overflow:auto;padding:12px;background:Canvas;color:CanvasText;border:1px solid GrayText;border-radius:10px;box-shadow:0 4px 18px #0003;font:14px system-ui";
				document.body.appendChild(recoveryPanel);
			}
			const item = document.createElement("details");
			const summary = document.createElement("summary");
			summary.textContent = label + " · " + statusText("status.open");
			summary.style.cursor = "pointer";
			const field = document.createElement("textarea");
			field.setAttribute("aria-label", label);
			field.readOnly = true;
			field.value = text;
			field.style.cssText = "width:100%;height:6em;margin:8px 0;box-sizing:border-box";
			const copy = document.createElement("button");
			copy.type = "button";
			copy.textContent = statusText("status.copy");
			copy.onclick = async () => {
				try {
					await navigator.clipboard.writeText(field.value);
					copy.textContent = statusText("status.copied");
				} catch {
					field.focus();
					field.select();
					copy.textContent = statusText("status.copyManually");
				}
			};
			const discard = document.createElement("button");
			discard.type = "button";
			discard.textContent = statusText("status.discard");
			discard.style.marginLeft = "12px";
			discard.onclick = () => {
				field.value = "";
				item.remove();
				if (!recoveryPanel?.childElementCount) clearRecovery();
			};
			for (const el of [summary, field, copy, discard]) item.appendChild(el);
			recoveryPanel.appendChild(item);
			recoveryPanel.scrollTop = recoveryPanel.scrollHeight;
		}

		function recoverPreview() {
			offerRecovery(previewText, statusText("status.previewIncomplete"));
			previewText = "";
		}

		function recoverFinal(text) {
			offerRecovery(text, statusText("status.finalNotInserted"));
			setStatus(statusText("status.sessionChanged"));
		}

		/** Pause preview updates once the user edits the draft. */
		function writePreviewSpan(text) {
			if (!ownsDraft()) return false;
			const current = draftText();
			if (draftOwner.changed) return false;
			const showingPreview = previewWritten.includes(current);
			if (previewWritten.length === 0 ? current !== previewBaseline : !showingPreview) return false;
			if (!setDraftText(text)) return false;
			const waitingForDraft = showingPreview && current !== text && draftText() !== text;
			previewWritten = waitingForDraft ? [text, current] : [text];
			return true;
		}

		/**
		 * Identifies the take a preview belongs to. Stopping and immediately
		 * starting again is allowed (nothing blocks it), so a preview still in
		 * flight from the previous take could otherwise write the OLD hypothesis
		 * into the new session and advance the chunk cursor from a stale count.
		 */
		let previewTake = 0;

		/** Reset the preview bookkeeping for a fresh recording. */
		function resetPreviewState() {
			draftOwner = captureOwner();
			previewChunkIndex = 0;
			previewText = "";
			previewBaseline = draftText();
			previewWritten = [];
			previewTake++;
		}

		/** Take the text after the preview, or null if the draft has lost that prefix. */
		function takePreviewSuffix(current) {
			// An earlier preview can be longer if the recognizer revised its result.
			let previewLength = -1;
			for (const text of previewWritten) {
				if (current.startsWith(text)) previewLength = Math.max(previewLength, text.length);
			}
			previewWritten = [];
			return previewLength < 0 ? null : current.slice(previewLength);
		}

		/** Replace the preview in place or append the transcript to the current draft. */
		function commitTranscript(baseline, finalText) {
			if (!ownsDraft()) return false;
			const current = draftText();
			if (draftOwner.changed) return false;
			const suffix = takePreviewSuffix(current);
			const prefix = suffix === null ? current : baseline;
			const sep = prefix && !/\s$/.test(prefix) ? " " : "";
			return setDraftText(prefix + sep + finalText + (suffix ?? ""));
		}

		/** Drop the live preview and keep any text entered after it. */
		function rollbackPreview(baseline) {
			if (!ownsDraft()) return;
			const suffix = takePreviewSuffix(draftText());
			if (!draftOwner.changed && suffix !== null) setDraftText(baseline + suffix);
		}

		/**
		 * Realtime preview for the LOCAL engine: transcribe what has been
		 * recorded so far and stream the hypothesis into the composer. Runs on
		 * a 3s cadence while recording; errors are silent (the final
		 * transcription on stop is authoritative).
		 */
		async function runLocalPreview() {
			if (!recording || !recorder || localPreviewRunning) return;
			localPreviewRunning = true;
			try {
				// Upload the container header (chunk 0) plus only the chunks the last
				// preview has not seen yet: re-sending the whole recording every 3 s
				// grew quadratically (up to ~16 MB per request at the 4.3 min cap).
				const first = recordingChunks.length > 0 ? recordingChunks[0] : null;
				const tail = recordingChunks.slice(previewChunkIndex);
				if (first === null || tail.length === 0) return;
				const blob = new Blob(previewChunkIndex === 0 ? recordingChunks.slice() : [first, ...tail], { type: recordingMimeType });
				if (blob.size < 200) return;
				// Snapshot how far the uploaded blob reaches BEFORE awaiting: ondataavailable
				// keeps firing during the request, and advancing to the CURRENT chunk count
				// afterwards marked that in-flight audio as already transcribed — the preview
				// then silently skipped 1-3 s of speech on every cycle.
				const sentThrough = previewChunkIndex + tail.length;
				const take = previewTake;
				const result = await transcribeLocal(blob);
				if (take !== previewTake) return; // a new take owns the composer now
				if (!recording || recordingStopping || !result.ok || !result.text) return;
				previewChunkIndex = sentThrough;
				previewText = previewText === "" ? result.text : previewText + " " + result.text;
				// Layer the accumulated hypothesis on top of the draft baseline
				// (never clobber the user's existing draft).
				const sep = recDraftBase && !/\s$/.test(recDraftBase) ? " " : "";
				writePreviewSpan(recDraftBase + sep + previewText);
			} catch { /* preview is best-effort */ }
			finally {
				localPreviewRunning = false;
			}
		}

		/** Start local recording: ensure the model first, then reuse MediaRecorder. */
		async function startLocalRecording() {
			if (!localReady) {
				setStatus(statusText("status.firstUseDownload"), true);
				const ok = await ensureLocalModel();
				if (!ok) return false;
				setStatus(statusText("status.localReadyPress", { hotkey: activeTriggerName() }), true);
				return false; // user presses again to start
			}
			return startRecording();
		}
		//#endregion

		/** Reflect recording/busy state on window so the mic button can read it. */
		function syncMicState() {
			window.__voiceScribeRecording = wsRecording || recording;
			window.__voiceScribeBusy = busy;
		}

		function toggleRecording() {
			// A stale holdStopPending (hold-mode release landed before an async
			// start finished and that start then failed) must not instantly stop
			// the next tap-mode recording.
			holdStopPending = false;
			// Stop the active capture regardless of any engine setting change.
			if (wsRecording) { stopWebSpeech(); syncMicState(); return; }
			if (recording) { stopRecording(); syncMicState(); return; }
			if (startPending) { cancelMicWait(); return; }
			if (busy) return;
			const engine = effectiveEngine();
			if (engine === "web-speech") {
				void startWebSpeech();
			} else if (engine === "local") {
				void startLocalRecording();
			} else {
				void startRecording();
			}
			syncMicState();
		}
		//#endregion

		//#region status bar
		let statusEl = null;
		function ensureStatusEl() {
			if (statusEl && document.body.contains(statusEl)) return statusEl;
			statusEl = document.createElement("div");
			statusEl.id = "dsh-voice-input-status";
			statusEl.style.cssText = [
				"position:fixed",
				"left:50%",
				"top:16px",
				"transform:translateX(-50%)",
				"z-index:99999",
				"background:rgba(20,20,26,0.92)",
				"color:#f4f5f7",
				"border:1px solid rgba(255,255,255,0.14)",
				"border-radius:999px",
				"padding:6px 16px",
				"font:13px/1.5 system-ui,sans-serif",
				"box-shadow:0 4px 24px rgba(0,0,0,0.35)",
				"transition:opacity .15s",
				"pointer-events:none"
			].join(";");
			statusEl.setAttribute("role", "status");
			statusEl.setAttribute("aria-live", "polite");
			statusEl.setAttribute("aria-atomic", "true");
			document.body.appendChild(statusEl);
			return statusEl;
		}
		let statusTimer = null;
		/**
		 * Show a status pill. Persistent statuses (recording / transcribing)
		 * stay visible until a non-persistent status replaces them; transient
		 * statuses (success / error) auto-fade after STATUS_FADE_MS.
		 * @param {string} text - status text.
		 * @param {boolean} [persistent=false] - keep visible (no auto-fade).
		 */
		function setStatus(text, persistent) {
			const el = ensureStatusEl();
			el.textContent = text;
			el.style.opacity = "1";
			if (statusTimer) clearTimeout(statusTimer);
			if (!persistent) {
				statusTimer = setTimeout(() => { el.style.opacity = "0"; }, 2600);
			}
		}
		//#endregion

		//#region push-to-talk (hold mode)
		/** A hold gesture is live (key/pointer down seen, up not yet). */
		let holdActive = false;
		/** Set when the user releases BEFORE an async start has finished —
		 *  startRecording consumes it and stops immediately, so releasing
		 *  early can never leave a recording running with nobody to stop it. */
		let holdStopPending = false;

		/** Start recording for the hold gesture (engine-routed). */
		function startHold() {
			holdStopPending = false;
			const engine = effectiveEngine();
			if (engine === "web-speech") {
				startWebSpeech();
			} else if (engine === "local") {
				void startLocalRecording();
			} else {
				void startRecording();
			}
			syncMicState();
		}

		/** Release: stop whatever is actually recording. When the async start
		 *  (getUserMedia) has not landed yet, cancel the permission wait. */
		function stopHold() {
			if (wsRecording) stopWebSpeech();
			else if (recording) stopRecording();
			else if (startPending) cancelMicWait();
			else holdStopPending = true;
			syncMicState();
		}

		/** Begin one hold gesture (keyboard or pointer). Idempotent. */
		function beginHold() {
			if (holdActive || busy || startPending || recording || wsRecording) return;
			holdActive = true;
			startHold();
		}

		/** End one hold gesture; no-op when nothing is being held. */
		function endHold() {
			if (!holdActive) return;
			holdActive = false;
			stopHold();
		}
		//#endregion

		//#region hotkey grammar
		/** Canonical tokens for modifier keys (lower-case). */
		const MODIFIER_TOKENS = ["ctrl", "alt", "shift", "meta"];
		/** Preserve editing and navigation keys, including modified variants. */
		const RESERVED_EDITOR_KEYS = new Set([
			"enter", "tab", "esc", "backspace", "delete", "insert", "home", "end",
			"pageup", "pagedown", "arrowup", "arrowdown", "arrowleft", "arrowright"
		]);
		/** Shared Ctrl/Command shortcuts for editing and browser commands. */
		const RESERVED_PRIMARY_KEYS = new Set([
			"a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m",
			"n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
			"0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "-", "=", "[", "]", ",", "space"
		]);
		const RESERVED_PRIMARY_SHIFT_KEYS = new Set([
			"a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m",
			"n", "o", "p", "r", "s", "t", "u", "v", "w", "y", "z", "=", "_", "space"
		]);
		const RESERVED_HOTKEYS = new Set([
			"f1", "f3", "f4", "f5", "f6", "f7", "f9", "f10", "f11", "f12",
			"shift+f3", "shift+f5", "shift+f6", "shift+f10",
			"ctrl+f2", "ctrl+f4", "ctrl+f5", "ctrl+f6", "meta+f7",
			"alt+d", "alt+e", "alt+f", "alt+f4", "alt+shift+a", "alt+shift+i", "alt+shift+n", "alt+shift+t",
			"ctrl+alt+r", "alt+meta+b", "alt+meta+c", "alt+meta+i", "alt+meta+j", "alt+meta+k", "alt+meta+n",
			"alt+shift+meta+i", "alt+shift+meta+v"
		]);

		/** Map a DOM KeyboardEvent.key to the canonical combo token. */
		function normalizeKeyToken(rawKey) {
			if (rawKey === " ") return "space";
			const lower = String(rawKey).toLowerCase();
			if (lower === "control") return "ctrl";
			if (lower === "escape") return "esc";
			if (lower === "option") return "alt";
			if (lower === "cmd" || lower === "command" || lower === "super" || lower === "win") return "meta";
			return lower;
		}

		/** Is a canonical token a modifier? */
		function isModifierToken(token) {
			return MODIFIER_TOKENS.indexOf(token) >= 0;
		}

		/** Is a canonical token usable as the trigger key of a combo? */
		function isValidKeyToken(token) {
			if (token.length === 1) return /^[\x21-\x7e]$/.test(token);
			if (token === "space" || RESERVED_EDITOR_KEYS.has(token)) return true;
			// f1..f24 function keys
			return /^f([1-9]|1\d|2[0-4])$/.test(token);
		}

		function isReservedHotkey(combo, key, mods) {
			if (RESERVED_EDITOR_KEYS.has(key) || RESERVED_HOTKEYS.has(combo)) return true;
			if (mods.alt || mods.ctrl === mods.meta) return false;
			return (mods.shift ? RESERVED_PRIMARY_SHIFT_KEYS : RESERVED_PRIMARY_KEYS).has(key);
		}

		/** Validate a custom shortcut and return its canonical form or a locale key. */
		function validateCustomHotkey(combo) {
			if (typeof combo !== "string") return { error: "hotkey.invalid" };
			const parts = combo.split("+").map((s) => s.trim()).filter((s) => s !== "");
			if (parts.length === 0) return { error: "hotkey.invalid" };
			const mods = { ctrl: false, alt: false, shift: false, meta: false };
			const keys = [];
			for (const part of parts) {
				const token = normalizeKeyToken(part);
				if (isModifierToken(token)) mods[token] = true;
				else keys.push(token);
			}
			if (keys.length === 0) return { error: "hotkey.needsModifier" };
			if (keys.length !== 1 || !isValidKeyToken(keys[0])) return { error: "hotkey.invalid" };
			const key = keys[0];
			if ((key.length === 1 || key === "space") && !mods.ctrl && !mods.alt && !mods.meta) {
				return { error: "hotkey.needsModifier" };
			}
			const canonical = MODIFIER_TOKENS.filter((mod) => mods[mod]).concat(key).join("+");
			if (isReservedHotkey(canonical, key, mods)) return { error: "hotkey.reserved" };
			return { combo: canonical, parsed: { mods, key, modOnly: false } };
		}

		function parseHotkeyCombo(combo) {
			return validateCustomHotkey(combo).parsed || null;
		}

		/** Resolve a stored hotkey (preset name or "custom:<combo>") to a parsed
		 *  combo. The Alt preset is the only modifier-only trigger. */
		function parseHotkey(hotkey) {
			if (hotkey === "alt") return { mods: { ctrl: false, alt: false, shift: false, meta: false }, key: "alt", modOnly: true };
			if (hotkey === "alt-space") return parseHotkeyCombo("alt+space");
			if (typeof hotkey !== "string") return null;
			if (hotkey.indexOf(CUSTOM_HOTKEY_PREFIX) === 0) return parseHotkeyCombo(hotkey.slice(CUSTOM_HOTKEY_PREFIX.length));
			return null;
		}

		/** Normalise free-typed input ("Control + Alt + J") into a canonical combo or "". */
		function canonicalComboText(text) {
			return validateCustomHotkey(text).combo || "";
		}

		function isComposingKey(event) {
			return event.isComposing || event.keyCode === 229 || event.getModifierState?.("AltGraph");
		}

		function validateEventHotkey(event) {
			const mods = MODIFIER_TOKENS.filter((mod) => event[mod + "Key"]);
			return validateCustomHotkey(mods.concat(normalizeKeyToken(event.key)).join("+"));
		}

		/** Serialize a usable shortcut from a KeyboardEvent. */
		function serializeEventKey(event) {
			return isComposingKey(event) ? null : validateEventHotkey(event).combo || null;
		}

		/** Human-readable label for a hotkey ("Alt", "Alt+Space", "Ctrl+Alt+J"). */
		function hotkeyDisplay(hotkey) {
			let combo = hotkey == null ? readHotkey() : hotkey;
			if (HOTKEYS.indexOf(combo) >= 0) return combo === "alt" ? "Alt" : "Alt+Space";
			if (typeof combo === "string" && combo.indexOf(CUSTOM_HOTKEY_PREFIX) === 0) combo = combo.slice(CUSTOM_HOTKEY_PREFIX.length);
			const parsed = parseHotkeyCombo(combo);
			if (!parsed) return "Alt";
			const label = [];
			if (parsed.mods.ctrl) label.push("Ctrl");
			if (parsed.mods.alt) label.push("Alt");
			if (parsed.mods.shift) label.push("Shift");
			if (parsed.mods.meta) label.push(typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "Command" : "Meta");
			label.push(displayKeyToken(parsed.key));
			return label.join("+");
		}

		/** Title-case a canonical key token for display. */
		function displayKeyToken(token) {
			if (token.length === 1) return token.toUpperCase();
			return token.charAt(0).toUpperCase() + token.slice(1); // Space, Enter, F9, ...
		}

		/**
		 * The active hotkey's label, read fresh so a settings change (or a
		 * session change) is reflected the next time a status string is built.
		 */
		function activeTriggerName() {
			return hotkeyDisplay();
		}

		/** Keyup matcher for ending a hold: releasing the trigger key or any
		 *  modifier that is part of the combo ends the hold (users release in
		 *  any order).
		 *  The RELEASE test deliberately ignores the other modifiers: Alt+Shift is
		 *  the Windows input-language switch, so the user is holding Alt exactly
		 *  when Shift goes down — reusing the keydown matcher (which requires
		 *  !shiftKey) meant releasing Alt then never ended the hold, leaving the
		 *  microphone live until the length cap. The generic matcher preserves
		 *  that: releasing the trigger key ("Alt") always ends the hold. */
		function matchesHoldRelease(event, hotkey) {
			const parsed = parseHotkey(hotkey);
			if (!parsed) return false;
			const token = normalizeKeyToken(event.key);
			if (token === parsed.key) return true;
			if (parsed.modOnly) return false;
			return (parsed.mods.alt && token === "alt") || (parsed.mods.ctrl && token === "ctrl")
				|| (parsed.mods.shift && token === "shift") || (parsed.mods.meta && token === "meta");
		}

		/** Match the configured hotkey from a keydown event (exact modifiers). */
		function matchesHotkey(event, hotkey) {
			if (isComposingKey(event)) return false;
			const parsed = parseHotkey(hotkey);
			if (!parsed) return false;
			if (normalizeKeyToken(event.key) !== parsed.key) return false;
			if (parsed.modOnly) {
				return !event.ctrlKey && !event.shiftKey && !event.metaKey;
			}
			if (parsed.mods.alt !== event.altKey) return false;
			if (parsed.mods.ctrl !== event.ctrlKey) return false;
			if (parsed.mods.shift !== event.shiftKey) return false;
			if (parsed.mods.meta !== event.metaKey) return false;
			return true;
		}
		//#endregion

		//#region hotkey handling
		/** Is the element an editable field (input / textarea / contenteditable)? */
		function isEditableElement(el) {
			if (!el) return false;
			const tag = el.tagName;
			return tag === "TEXTAREA" || tag === "INPUT" || el.isContentEditable === true;
		}

		/** Is the editable element the composer (or inside it)? */
		function isComposerEditable(el) {
			if (!el || typeof el.closest !== "function") return false;
			// DSH 0.1.2+ renders the composer as a Lexical contenteditable inside
			// [data-composer-card]; there is no textarea to match any more, so
			// containment in the composer card is the reliable test (it also keeps
			// Alt working while the composer - the normal case - has focus).
			if (el.closest('[data-composer-card="true"]') || el.closest("[data-composer-card]")) return true;
			const editor = findComposerEditor();
			return editor !== null && (el === editor || editor.contains(el));
		}

		let lastToggleAt = 0;
		function onKeyDown(event) {
			if (event.defaultPrevented) return;
			const hotkey = readHotkey();
			if (!matchesHotkey(event, hotkey)) return;
			if (event.repeat) return; // holding Alt+Space must not re-toggle
			// Never hijack Alt while the user is typing in a non-composer field
			// (search box, settings inputs…) — toggling recording there is a
			// surprise, and Alt is often needed for input methods.
			const active = document.activeElement;
			if (active && isEditableElement(active) && !isComposerEditable(active)) return;
			// Push-to-talk: keydown starts the hold, keyup (below) stops it.
			if (readMode() === "hold") {
				event.preventDefault();
				event.stopPropagation();
				beginHold();
				return;
			}
			// Swallow the key's default action FIRST: returning inside the debounce
			// window used to let the browser act on a bare Alt (focus the menu bar).
			event.preventDefault();
			event.stopPropagation();
			// Debounce double-toggles.
			const now = Date.now();
			if (now - lastToggleAt < HOTKEY_DEBOUNCE_MS) return;
			lastToggleAt = now;
			toggleRecording();
		}

		/** Push-to-talk release: stop + transcribe. */
		function onKeyUp(event) {
			if (readMode() !== "hold") return;
			if (!matchesHoldRelease(event, readHotkey())) return;
			if (!holdActive) return;
			event.preventDefault();
			event.stopPropagation();
			endHold();
		}

		/** Losing the window mid-recording must not leave the mic on. Hold mode
		 *  treats blur as the release gesture (transcribe); tap mode cancels —
		 *  Alt+Tab starts recording on the Alt keydown and the user never
		 *  intended text for the composer. */
		function onWindowBlur() {
			// A stop already requested by the user owns its outcome, even
			// when the browser delivers onstop/onend after the focus change.
			if (recordingStopping || (wsRecording && pendingWsStop)) return;
			if (startPending) {
				cancelMicWait();
				return;
			}
			if (holdActive) {
				endHold();
				return;
			}
			if (wsRecording) {
				discardWsOnEnd = true;
				stopWebSpeech();
			} else if (recording) {
				discardOnStop = true;
				stopRecording();
			}
		}

		function mountHotkey() {
			window.addEventListener("keydown", onKeyDown, true);
			window.addEventListener("keyup", onKeyUp, true);
			window.addEventListener("blur", onWindowBlur);
		}
		function unmountHotkey() {
			window.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("keyup", onKeyUp, true);
			window.removeEventListener("blur", onWindowBlur);
			// Disabling/reloading the plugin must release capture immediately and
			// prevent pending ASR/polish work from writing into a retired composer.
			clientLifecycle++;
			wsTake++;
			cancelMicWait("");
			holdActive = false;
			holdStopPending = false;
			if (wsStopWatchdog !== null) { clearTimeout(wsStopWatchdog); wsStopWatchdog = null; }
			if (recognition) {
				recognition.onresult = recognition.onerror = recognition.onend = null;
				try { recognition.abort(); } catch { /* already ended */ }
				recognition = null;
			}
			wsRecording = false;
			pendingWsStop = false;
			clearTimeout(recordingStopWatchdog);
			recordingStopWatchdog = null;
			if (recorder) {
				recorder.ondataavailable = recorder.onstop = null;
				try { recorder.stop(); } catch { /* already inactive */ }
				recorder = null;
			}
			recordingChunks = [];
			if (stream) {
				stream.getTracks().forEach((track) => track.stop());
				stream = null;
			}
			recording = false;
			recordingStopping = false;
			busy = false;
			if (recordingCapTimer) { clearTimeout(recordingCapTimer); recordingCapTimer = null; }
			clearInterval(localPreviewTimer);
			localPreviewTimer = null;
			previewTake++;
			stopLevelMeter();
			rollbackPreview(previewBaseline);
			draftOwner = null;
			clearRecovery();
			previewText = previewBaseline = recDraftBase = wsDraftBase = wsFinalText = wsLastInterim = "";
			previewWritten = [];
			for (const controller of hostControllers) controller.abort();
			if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
			if (statusEl) statusEl.style.opacity = "0";
			syncMicState();
		}
		//#endregion

		//#region boot
		function boot() {
			mountHotkey();
			// Pre-fetch settings so the first transcribe has the host defaults in view (harmless).
			void fetchSettings().then(applyHostSettings).catch(() => {});
			// Warm the local-model readiness flag so "auto" can route correctly
			// on the very first Alt tap.
			void refreshLocalStatus().catch(() => {});
		}

		/** Auto-fallback: browser speech is unreachable → prep the local engine. */
		async function autoFallbackToLocal() {
			setStatus(statusText("status.switchingToLocal"), true);
			if (localReady) {
				setStatus(statusText("status.switchedToLocalPress", { hotkey: activeTriggerName() }), true);
				return;
			}
			const ok = await ensureLocalModel();
			if (ok) setStatus(statusText("status.localReadyPress", { hotkey: activeTriggerName() }), true);
		}
		//#endregion

		//#region dsh-voice-scribe: settings UI
		/** The settings section's locale namespace. */
		const SETTINGS_NS = "settings.voiceScribe";
		/** Settings section id used for slots registration. */
		const SETTINGS_SECTION_ID = "voice-scribe";

		/** Settings row dictionaries — nested per-locale (the shape DSH's locale service expects). */
		const settingsLocale = {
			zh: {
				"section.title": "语音输入",
				"engine.title": "识别引擎",
				"engine.auto": "自动（推荐）：本地离线识别优先，浏览器识别不可用时自动切换",
				"engine.web-speech": "浏览器内置识别（Web Speech）",
				"engine.local": "本地离线识别（SenseVoice，零配置、零 key、不出本机）",
				"engine.cloud-asr": "云端 ASR（OpenAI 兼容，需配置 API key）",
				"local.ready": "✅ 本地识别模型已就绪",
				"local.downloading": "⏳ 本地识别模型下载中…",
				"local.missing": "ℹ️ 本地识别模型未下载（首次使用自动下载约 230MB，只需一次）",
				"local.checking": "正在读取本地模型状态…",
				"local.unavailable": "无法读取本地模型状态",
				"local.download": "下载模型",
				"local.resume": "继续下载",
				"local.cancel": "取消下载",
				"local.cancelling": "正在取消下载…",
				"local.paused": "下载已取消，进度已保留",
				"local.failed": "下载失败",
				"local.commandFailed": "无法更改下载状态，请稍后重试",
				"language.title": "识别语言",
				"language.auto": "自动（跟随系统）",
				"language.note": "支持中/英/粤/日/韩；本地离线识别会自动检测语言，此选项作用于浏览器与云端识别。",
				"device.title": "麦克风设备",
				"device.default": "系统默认（由浏览器决定）",
				"device.unnamed": "麦克风 {n}（授权一次后显示名称）",
				"device.missing": "已保存的设备（当前不可用）",
				"device.note": "上次录音实际使用的是：{name}",
				"device.noteEmpty": "尚未录音。设备名称需要授权一次才能读取；「系统默认」由浏览器决定，可能与系统默认设备不同——若电平条不动或识别为空，请在这里指定设备。",
				"hotkey.title": "热键",
				"hotkey.alt": "Alt（点按切换）",
				"hotkey.alt-space": "Alt + 空格",
				"hotkey.custom": "自定义…",
				"hotkey.customHint": "点击「记录」后按下快捷键，也可直接输入。可用示例包括 Ctrl+Alt+J、F8、Alt+Space。",
				"hotkey.record": "记录",
				"hotkey.recording": "记录中…（Esc 或再点取消）",
				"hotkey.save": "保存",
				"hotkey.saved": "✅ 已保存",
				"hotkey.invalid": "❌ 无法识别的组合键",
				"hotkey.needsModifier": "❌ 请用 Ctrl、Alt 或 Command 配合另一个键，或使用未保留的功能键。",
				"hotkey.reserved": "❌ 这是浏览器或编辑器的保留快捷键，请换一个。",
				"hotkey.placeholder": "尚未记录快捷键",
				"mode.title": "触发方式",
				"mode.tap": "点按切换：按一下开始，再按一下结束",
				"mode.hold": "按住说话：按住录音，松开自动转写",
				"polish.title": "润色（复用 DSH 模型）",
				"polish.on": "开启",
				"polish.off": "关闭",
				"polish.modelTitle": "润色模型",
				"polish.modelEmpty": "未检测到可用模型：请先在 DSH 设置 → 模型 中配置一个 provider",
				"polish.modelFailed": "读取模型列表失败",
				"hint": "润色开启后，转写文本会通过 DSH 已配置的模型清理口头禅、补标点；失败时保留原始转写。",
				"prompt.title": "润色提示词（自定义）",
				"prompt.placeholder": "留空使用默认提示词：最小必要修正——删口头禅、改同音错字、补标点，不改写不扩写。",
				"prompt.saved": "✅ 已保存，下次润色生效",
				"prompt.failed": "❌ 保存失败",
				"prompt.reset": "恢复默认",
				"prompt.resetDone": "✅ 已恢复默认",
				"hw.title": "热词替换表（hot.txt，可选）",
				"hw.loaded": "已加载 {n} 条替换规则，每次转写后自动应用",
				"hw.empty": "未创建热词表",
				"hw.error": "解析出错",
				"hw.note": "每行一条：正确词=错误词1|错误词2，或 /正则/替换/flags。用于把识别错的人名、术语、项目名替换回来；修改保存后下次转写生效。",
				"cloud.title": "云端 ASR 配置（服务端保存，key 不进浏览器）",
				"cloud.url": "接口地址 (Base URL)",
				"cloud.model": "模型 (Model)",
				"cloud.key": "API Key",
				"cloud.keySet": "已配置（留空保持不变）",
				"cloud.save": "保存配置",
				"cloud.saved": "✅ 配置已保存",
				"cloud.failed": "❌ 保存失败",
				"cloud.placeholderUrl": "https://api.groq.com/openai/v1/audio/transcriptions",
				"cloud.placeholderModel": "whisper-large-v3",
				"cloud.urlInvalid": "❌ 接口地址需以 http(s):// 开头",
				"cloud.clearKey": "清除已保存 Key",
				"cloud.keyCleared": "✅ 已清除",
				"cloud.providerTitle": "云端服务链（按顺序尝试，失败自动切换下一个）",
				"cloud.addProvider": "+ 添加服务",
				"cloud.removeProvider": "移除",
				"cloud.providerPlaceholderUrl": "https://api.groq.com/openai/v1/audio/transcriptions",
				"cloud.providerPlaceholderModel": "whisper-large-v3",
				"mic.tooltip": "语音输入（Alt）",
				"mic.tooltipHold": "语音输入（按住说话）",
				"mic.recording": "录音中…点击停止",
				"mic.transcribing": "转写中…",
				"mic.unavailable": "语音输入暂不可用",
				"warn.wsUnsupported": "⚠️ 当前浏览器不支持 Web Speech，请用 Chrome/Edge，或切换到云端引擎",
				"warn.wsChrome": "⚠️ Chrome 的浏览器识别依赖 Google 服务，国内网络通常不可用。建议使用 Edge（微软服务，国内可用）或切换「云端 ASR」",
				"warn.noKey": "⚠️ 尚未配置 API key，云端转写会失败",
				"status.empty": "未识别到文字（请靠近麦克风再说一次）",
				"status.transcribeFailed": "转写失败",
				"status.timeout": "请求超时",
				"status.silenceHint": "，输入电平≈0（可能是设备选错、麦克风被静音，或被其他程序占用）",
				"status.webSpeechUnsupported": "此浏览器不支持 Web Speech 识别（请用 Chrome/Edge）",
				"status.permissionDenied": "❌ 麦克风权限被拒绝（请在浏览器地址栏授予麦克风权限）",
				"status.permissionDeniedShort": "权限被拒绝",
				"status.noSpeech": "未检测到语音",
				"status.webSpeechNetwork": "❌ 浏览器语音识别不可用：识别服务需访问 Google/微软，当前网络无法连接。请到 设置 → 语音输入 切换「本地离线识别」或「云端 ASR」",
				"status.recognitionError": "❌ 识别错误：{error}",
				"status.cancelled": "已取消",
				"status.noContinuousSpeech": "录音已结束（未检测到持续语音）",
				"status.recording": "🎙 录音中…（{action}）",
				"status.releaseToStop": "松开结束",
				"status.tapToStop": "再按一次结束",
				"status.recognitionStartFailed": "❌ 启动识别失败：{message}",
				"status.unknownError": "未知错误",
				"status.transcribing": "⏳ 转写中…",
				"status.polishing": "✨ 润色中…",
				"status.inserted": "✅ 已插入",
				"status.processing": "⏳ 处理中…",
				"status.waitingForMicrophone": "等待麦克风权限… 再次点按或松开长按可取消",
				"status.microphoneTimeout": "等待麦克风超时，请检查权限后重试",
				"status.microphoneUnsupported": "此浏览器不支持麦克风（需要 HTTPS 或 localhost）",
				"status.microphoneFallback": "⚠️ 之前选择的麦克风已不可用，已回退到系统默认设备 · ",
				"status.microphoneAccessFailed": "无法访问麦克风：{error}",
				"status.recordingStartFailed": "❌ 无法启动录音：{message}",
				"status.mediaRecorderUnavailable": "MediaRecorder 不可用",
				"status.microphoneStopped": "麦克风已停止",
				"status.maxDurationReached": "⏱ 已达最长录音时长，自动转写…",
				"status.recordingTooShort": "录音太短，未转写",
				"status.localTranscribing": "⏳ 本地离线转写中…",
				"status.transcribeFailedWithMessage": "❌ 转写失败：{message}",
				"status.checkAsrSettings": "请检查设置中的 ASR 配置",
				"status.audioDecodeTimeout": "音频解码超时（请重试，或缩短录音）",
				"status.audioDecodeUnsupported": "此浏览器不支持音频解码",
				"status.downloadStartFailed": "无法启动下载",
				"status.downloadCancelled": "本地模型下载已取消，可在设置中继续",
				"status.downloadStatusFailed": "无法获取下载状态",
				"status.downloadFailed": "❌ 本地识别模型下载失败：{message}",
				"status.audioDecodeEmpty": "未解码到有效音频（请重试）",
				"status.localTranscribeFailed": "本地转写失败",
				"status.recoveryLabel": "语音转写恢复",
				"status.open": "展开查看",
				"status.copy": "复制",
				"status.copied": "已复制",
				"status.copyManually": "请手动复制",
				"status.discard": "丢弃",
				"status.previewIncomplete": "语音预览（未完成）",
				"status.finalNotInserted": "语音终稿（未插入）",
				"status.sessionChanged": "会话已切换或输入框不可用，请手动复制终稿",
				"status.firstUseDownload": "⏳ 首次使用需下载本地识别模型（约 230MB，只需一次）…",
				"status.localReadyPress": "✅ 本地识别模型就绪，请再按一次 {hotkey} 开始说话",
				"status.switchingToLocal": "🔁 浏览器识别不可用，正在切换本地离线识别（首次使用需下载模型约 230MB，只需一次）…",
				"status.switchedToLocalPress": "🔁 已切换到本地离线识别，请再按一次 {hotkey}",
				"language.zh": "普通话 (zh-CN)",
				"language.en": "英语 (en-US)",
				"language.yue": "粤语 (Cantonese)",
				"language.ja": "日语 (ja-JP)",
				"language.ko": "韩语 (ko-KR)"
			},
			en: {
				"section.title": "Voice Input",
				"engine.title": "Recognition engine",
				"engine.auto": "Auto (recommended): local offline first, falls back when Web Speech is unavailable",
				"engine.web-speech": "Browser Web Speech",
				"engine.local": "Local offline (SenseVoice, zero config, audio never leaves the machine)",
				"engine.cloud-asr": "Cloud ASR (OpenAI-compatible, requires API key)",
				"local.ready": "✅ Local model ready",
				"local.downloading": "⏳ Local model downloading…",
				"local.missing": "ℹ️ Local model not downloaded (auto-downloads ~230MB on first use, once)",
				"local.checking": "Checking local model status…",
				"local.unavailable": "Could not check local model status",
				"local.download": "Download model",
				"local.resume": "Resume download",
				"local.cancel": "Cancel download",
				"local.cancelling": "Cancelling download…",
				"local.paused": "Download cancelled. Progress is saved.",
				"local.failed": "Download failed",
				"local.commandFailed": "Could not change the download. Try again shortly.",
				"language.title": "Recognition language",
				"language.auto": "Auto (follow system)",
				"language.note": "Chinese / English / Cantonese / Japanese / Korean supported. The local offline engine auto-detects the language; this choice applies to browser and cloud recognition.",
				"device.title": "Microphone device",
				"device.default": "System default (chosen by the browser)",
				"device.unnamed": "Microphone {n} (name appears after one recording)",
				"device.missing": "Saved device (currently unavailable)",
				"device.note": "Last recording actually used: {name}",
				"device.noteEmpty": "No recording yet. Device names need one granted recording to be readable; \"System default\" is decided by the browser and can differ from the OS default — if the level meter stays flat or nothing is transcribed, pin a device here.",
				"hotkey.title": "Hotkey",
				"hotkey.alt": "Alt (tap to toggle)",
				"hotkey.alt-space": "Alt + Space",
				"hotkey.custom": "Custom…",
				"hotkey.customHint": "Click Record and press your shortcut, or type it in the box. Examples include Ctrl+Alt+J, F8, and Alt+Space.",
				"hotkey.record": "Record",
				"hotkey.recording": "Recording… (Esc or click again to cancel)",
				"hotkey.save": "Save",
				"hotkey.saved": "✅ Saved",
				"hotkey.invalid": "❌ Unrecognized key combination",
				"hotkey.needsModifier": "❌ Combine Ctrl, Alt, or Command with another key, or use an unreserved function key.",
				"hotkey.reserved": "❌ This shortcut is reserved by the browser or editor. Choose another shortcut.",
				"hotkey.placeholder": "No shortcut recorded yet",
				"mode.title": "Trigger mode",
				"mode.tap": "Tap to toggle: press to start, press again to stop",
				"mode.hold": "Push-to-talk: hold to record, release to transcribe",
				"polish.title": "Polish (reuse DSH model)",
				"polish.on": "On",
				"polish.off": "Off",
				"polish.modelTitle": "Polish model",
				"polish.modelEmpty": "No model available — configure a provider in DSH Settings → Models first.",
				"polish.modelFailed": "Failed to load the model list",
				"hint": "When on, the transcript is cleaned (fillers removed, punctuation fixed) by a DSH-configured model; the raw transcript is kept if polishing fails.",
				"prompt.title": "Polish prompt (custom)",
				"prompt.placeholder": "Leave empty for the default prompt: minimal corrections — remove fillers, fix homophones, restore punctuation. Never rewrites.",
				"prompt.saved": "✅ Saved — applies to the next polish",
				"prompt.failed": "❌ Save failed",
				"prompt.reset": "Reset to default",
				"prompt.resetDone": "✅ Reset to default",
				"hw.title": "Hot words / replacement table (hot.txt, optional)",
				"hw.loaded": "{n} replacement rules loaded, applied after every transcription",
				"hw.empty": "No hot-word table yet",
				"hw.error": "Parse error",
				"hw.note": "One rule per line: correct=wrong1|wrong2, or /regex/replacement/flags. Use it to fix mis-recognized names, terms and project names; changes apply on the next transcription.",
				"cloud.title": "Cloud ASR config (stored server-side; key never enters the browser)",
				"cloud.url": "Base URL",
				"cloud.model": "Model",
				"cloud.key": "API Key",
				"cloud.keySet": "Configured (leave blank to keep)",
				"cloud.save": "Save config",
				"cloud.saved": "✅ Config saved",
				"cloud.failed": "❌ Save failed",
				"cloud.placeholderUrl": "https://api.groq.com/openai/v1/audio/transcriptions",
				"cloud.placeholderModel": "whisper-large-v3",
				"cloud.urlInvalid": "❌ Base URL must start with http(s)://",
				"cloud.clearKey": "Clear saved key",
				"cloud.keyCleared": "✅ Cleared",
				"cloud.providerTitle": "Cloud provider chain (tried in order, auto-fails-over)",
				"cloud.addProvider": "+ Add provider",
				"cloud.removeProvider": "Remove",
				"cloud.providerPlaceholderUrl": "https://api.groq.com/openai/v1/audio/transcriptions",
				"cloud.providerPlaceholderModel": "whisper-large-v3",
				"mic.tooltip": "Voice input (Alt)",
				"mic.tooltipHold": "Voice input (push-to-talk)",
				"mic.recording": "Recording… click to stop",
				"mic.transcribing": "Transcribing…",
				"mic.unavailable": "Voice input unavailable",
				"warn.wsUnsupported": "⚠️ Web Speech is unsupported in this browser — use Chrome/Edge or switch to the cloud engine.",
				"warn.wsChrome": "⚠️ Chrome's Web Speech relies on Google's service, usually unreachable in mainland-China networks. Use Edge (Microsoft service, works) or switch to cloud ASR.",
				"warn.noKey": "⚠️ No API key configured — cloud transcription will fail.",
				"status.empty": "No text recognized. Move the microphone closer and try again.",
				"status.transcribeFailed": "Transcription failed",
				"status.timeout": "Request timed out",
				"status.silenceHint": " (input level ≈ 0; the wrong device may be selected, the microphone may be muted, or another program may be using it)",
				"status.webSpeechUnsupported": "This browser does not support Web Speech recognition. Use Chrome or Edge.",
				"status.permissionDenied": "❌ Microphone permission was denied. Allow microphone access in the browser address bar.",
				"status.permissionDeniedShort": "permission denied",
				"status.noSpeech": "No speech detected",
				"status.webSpeechNetwork": "❌ Browser speech recognition is unavailable because its Google/Microsoft service cannot be reached. Switch to local or cloud recognition in Voice Input settings.",
				"status.recognitionError": "❌ Recognition error: {error}",
				"status.cancelled": "Cancelled",
				"status.noContinuousSpeech": "Recording ended without continuous speech",
				"status.recording": "🎙 Recording… ({action})",
				"status.releaseToStop": "release to stop",
				"status.tapToStop": "press again to stop",
				"status.recognitionStartFailed": "❌ Could not start recognition: {message}",
				"status.unknownError": "unknown error",
				"status.transcribing": "⏳ Transcribing…",
				"status.polishing": "✨ Polishing…",
				"status.inserted": "✅ Inserted",
				"status.processing": "⏳ Processing…",
				"status.waitingForMicrophone": "Waiting for microphone permission… Press again or release the hold key to cancel",
				"status.microphoneTimeout": "Microphone permission timed out. Check the permission and try again.",
				"status.microphoneUnsupported": "This browser does not support microphones. HTTPS or localhost is required.",
				"status.microphoneFallback": "⚠️ The selected microphone is unavailable. Falling back to the system default · ",
				"status.microphoneAccessFailed": "Could not access the microphone: {error}",
				"status.recordingStartFailed": "❌ Could not start recording: {message}",
				"status.mediaRecorderUnavailable": "MediaRecorder is unavailable",
				"status.microphoneStopped": "microphone stopped",
				"status.maxDurationReached": "⏱ Maximum recording duration reached. Transcribing…",
				"status.recordingTooShort": "Recording was too short to transcribe",
				"status.localTranscribing": "⏳ Transcribing locally…",
				"status.transcribeFailedWithMessage": "❌ Transcription failed: {message}",
				"status.checkAsrSettings": "check the ASR settings",
				"status.audioDecodeTimeout": "Audio decoding timed out. Try again or shorten the recording.",
				"status.audioDecodeUnsupported": "This browser does not support audio decoding",
				"status.downloadStartFailed": "Could not start the download",
				"status.downloadCancelled": "Local model download cancelled. You can continue it in settings.",
				"status.downloadStatusFailed": "Could not get the download status",
				"status.downloadFailed": "❌ Local recognition model download failed: {message}",
				"status.audioDecodeEmpty": "No valid audio could be decoded. Try again.",
				"status.localTranscribeFailed": "Local transcription failed",
				"status.recoveryLabel": "Voice transcription recovery",
				"status.open": "open",
				"status.copy": "Copy",
				"status.copied": "Copied",
				"status.copyManually": "Copy manually",
				"status.discard": "Discard",
				"status.previewIncomplete": "Voice preview (incomplete)",
				"status.finalNotInserted": "Final voice text (not inserted)",
				"status.sessionChanged": "The session changed or the input is unavailable. Copy the final text manually.",
				"status.firstUseDownload": "⏳ First use downloads the local recognition model (about 230 MB, once)…",
				"status.localReadyPress": "✅ The local recognition model is ready. Press {hotkey} again to start speaking.",
				"status.switchingToLocal": "🔁 Browser recognition is unavailable. Switching to local recognition (first use downloads about 230 MB)…",
				"status.switchedToLocalPress": "🔁 Switched to local recognition. Press {hotkey} again.",
				"language.zh": "Chinese (zh-CN)",
				"language.en": "English (en-US)",
				"language.yue": "Cantonese (yue-Hant-HK)",
				"language.ja": "Japanese (ja-JP)",
				"language.ko": "Korean (ko-KR)"
			}
		};
		settingsLocale.ru = {
			"section.title": "Голосовой ввод",
			"engine.title": "Движок распознавания",
			"engine.auto": "Автоматически (рекомендуется): сначала локальное распознавание, при недоступности браузерного — переключение",
			"engine.web-speech": "Встроенное распознавание браузера (Web Speech)",
			"engine.local": "Локальное распознавание (SenseVoice, без настройки и ключа, аудио не покидает компьютер)",
			"engine.cloud-asr": "Облачный ASR (совместимый с OpenAI, нужен API-ключ)",
			"local.ready": "✅ Локальная модель готова",
			"local.downloading": "⏳ Загружается локальная модель…",
			"local.missing": "ℹ️ Локальная модель не загружена. При первом запуске загрузится около 230 МБ.",
			"local.checking": "Проверяю состояние локальной модели…",
			"local.unavailable": "Не удалось получить состояние локальной модели",
			"local.download": "Загрузить модель",
			"local.resume": "Продолжить загрузку",
			"local.cancel": "Отменить загрузку",
			"local.cancelling": "Отмена загрузки…",
			"local.paused": "Загрузка отменена, прогресс сохранён",
			"local.failed": "Ошибка загрузки",
			"local.commandFailed": "Не удалось изменить состояние загрузки. Повтори попытку позже.",
			"language.title": "Язык распознавания",
			"language.auto": "Автоматически (по языку системы)",
			"language.note": "Поддерживаются китайский, английский, кантонский, японский и корейский. Локальный движок определяет язык автоматически, этот выбор действует для браузерного и облачного распознавания.",
			"device.title": "Микрофон",
			"device.default": "Системный по умолчанию (выбирает браузер)",
			"device.unnamed": "Микрофон {n} (название появится после одной записи)",
			"device.missing": "Сохранённый микрофон сейчас недоступен",
			"device.note": "Фактически использованный микрофон в последней записи: {name}",
			"device.noteEmpty": "Записей пока нет. Названия устройств появятся после одного разрешённого сеанса. Системный вариант выбирает браузер, поэтому он может отличаться от системного микрофона. Если индикатор уровня не двигается или текст пустой, выбери устройство здесь.",
			"hotkey.title": "Горячая клавиша",
			"hotkey.alt": "Alt (нажать для переключения)",
			"hotkey.alt-space": "Alt + пробел",
			"hotkey.custom": "Своя комбинация…",
			"hotkey.customHint": "Нажми «Записать» и введи комбинацию или напечатай её вручную. Примеры: Command+Shift+X или F8.",
			"hotkey.record": "Записать",
			"hotkey.recording": "Ожидание… (Esc или повторный клик отменяет)",
			"hotkey.save": "Сохранить",
			"hotkey.saved": "✅ Сохранено",
			"hotkey.invalid": "❌ Не удалось распознать комбинацию клавиш",
			"hotkey.needsModifier": "❌ Используй Ctrl, Alt или Command вместе с другой клавишей либо свободную функциональную клавишу.",
			"hotkey.reserved": "❌ Эта комбинация занята браузером или редактором. Выбери другую.",
			"hotkey.placeholder": "Комбинация ещё не записана",
			"mode.title": "Режим запуска",
			"mode.tap": "Переключение нажатием: одно нажатие начинает запись, второе завершает",
			"mode.hold": "Нажми и говори: удерживай клавишу, отпусти для расшифровки",
			"polish.title": "Улучшение текста (модель DSH)",
			"polish.on": "Включено",
			"polish.off": "Выключено",
			"polish.modelTitle": "Модель для улучшения текста",
			"polish.modelEmpty": "Доступные модели не найдены. Сначала настрой provider в DSH → Модели.",
			"polish.modelFailed": "Не удалось загрузить список моделей",
			"hint": "При включении модель DSH убирает слова-паразиты и добавляет пунктуацию. При ошибке сохраняется исходная расшифровка.",
			"prompt.title": "Промпт улучшения текста",
			"prompt.placeholder": "Оставь пустым для промпта по умолчанию: только убрать слова-паразиты, исправить омонимы и добавить пунктуацию, без переписывания и расширения текста.",
			"prompt.saved": "✅ Сохранено, применится при следующем улучшении",
			"prompt.failed": "❌ Не удалось сохранить",
			"prompt.reset": "Восстановить по умолчанию",
			"prompt.resetDone": "✅ Настройки по умолчанию восстановлены",
			"hw.title": "Таблица замены терминов (hot.txt, необязательно)",
			"hw.loaded": "Загружено правил замены: {n}. Они применяются после каждой расшифровки.",
			"hw.empty": "Таблица терминов ещё не создана",
			"hw.error": "Ошибка разбора",
			"hw.note": "Одно правило в строке: правильное слово=ошибка1|ошибка2 или /регулярное выражение/замена/флаги. Используй для имён, терминов и названий проектов.",
			"cloud.title": "Настройки облачного ASR (сохраняются на сервере, ключ не попадает в браузер)",
			"cloud.url": "Адрес API (Base URL)",
			"cloud.model": "Модель",
			"cloud.key": "API-ключ",
			"cloud.keySet": "Настроен (оставь пустым, чтобы не менять)",
			"cloud.save": "Сохранить настройки",
			"cloud.saved": "✅ Настройки сохранены",
			"cloud.failed": "❌ Не удалось сохранить",
			"cloud.placeholderUrl": "https://api.groq.com/openai/v1/audio/transcriptions",
			"cloud.placeholderModel": "whisper-large-v3",
			"cloud.urlInvalid": "❌ Адрес API должен начинаться с http:// или https://",
			"cloud.clearKey": "Удалить сохранённый ключ",
			"cloud.keyCleared": "✅ Ключ удалён",
			"cloud.providerTitle": "Цепочка облачных сервисов (по порядку, с автоматическим переключением при ошибке)",
			"cloud.addProvider": "+ Добавить сервис",
			"cloud.removeProvider": "Удалить",
			"cloud.providerPlaceholderUrl": "https://api.groq.com/openai/v1/audio/transcriptions",
			"cloud.providerPlaceholderModel": "whisper-large-v3",
			"mic.tooltip": "Голосовой ввод (Alt)",
			"mic.tooltipHold": "Голосовой ввод (нажми и говори)",
			"mic.recording": "Идёт запись… нажми для остановки",
			"mic.transcribing": "Расшифровка…",
			"mic.unavailable": "Голосовой ввод недоступен",
			"warn.wsUnsupported": "⚠️ Этот браузер не поддерживает Web Speech. Используй Chrome или Edge либо выбери облачный движок.",
			"warn.wsChrome": "⚠️ Web Speech в Chrome зависит от сервиса Google и может быть недоступен в текущей сети. Используй Edge или облачный ASR.",
			"warn.noKey": "⚠️ API-ключ не настроен, облачная расшифровка не будет работать.",
			"status.empty": "Текст не распознан. Поднеси микрофон ближе и повтори.",
			"status.transcribeFailed": "Не удалось расшифровать речь",
			"status.timeout": "Превышено время ожидания",
			"status.silenceHint": " (уровень входа ≈ 0. Возможно, выбран не тот микрофон, он отключён или занят другой программой)",
			"status.webSpeechUnsupported": "Этот браузер не поддерживает Web Speech. Используй Chrome или Edge.",
			"status.permissionDenied": "❌ Доступ к микрофону запрещён. Разреши микрофон в адресной строке браузера.",
			"status.permissionDeniedShort": "доступ запрещён",
			"status.noSpeech": "Речь не обнаружена",
			"status.webSpeechNetwork": "❌ Браузерное распознавание недоступно. Переключись в настройках голосового ввода на локальное или облачное распознавание.",
			"status.recognitionError": "❌ Ошибка распознавания: {error}",
			"status.cancelled": "Отменено",
			"status.noContinuousSpeech": "Запись завершена: непрерывная речь не обнаружена",
			"status.recording": "🎙 Запись… ({action})",
			"status.releaseToStop": "отпусти для завершения",
			"status.tapToStop": "нажми ещё раз для завершения",
			"status.recognitionStartFailed": "❌ Не удалось запустить распознавание: {message}",
			"status.unknownError": "неизвестная ошибка",
			"status.transcribing": "⏳ Расшифровка…",
			"status.polishing": "✨ Улучшение текста…",
			"status.inserted": "✅ Текст вставлен",
			"status.processing": "⏳ Обработка…",
			"status.waitingForMicrophone": "Ожидание доступа к микрофону… Нажми ещё раз или отпусти клавишу, чтобы отменить.",
			"status.microphoneTimeout": "Истекло время ожидания микрофона. Проверь разрешение и повтори попытку.",
			"status.microphoneUnsupported": "Этот браузер не поддерживает микрофон. Нужен HTTPS или localhost.",
			"status.microphoneFallback": "⚠️ Выбранный микрофон недоступен, использовано системное устройство · ",
			"status.microphoneAccessFailed": "Не удалось получить доступ к микрофону: {error}",
			"status.recordingStartFailed": "❌ Не удалось начать запись: {message}",
			"status.mediaRecorderUnavailable": "MediaRecorder недоступен",
			"status.microphoneStopped": "микрофон остановлен",
			"status.maxDurationReached": "⏱ Достигнута максимальная длительность записи, запускаю расшифровку…",
			"status.recordingTooShort": "Запись слишком короткая, текст не расшифрован",
			"status.localTranscribing": "⏳ Локальная расшифровка…",
			"status.transcribeFailedWithMessage": "❌ Не удалось расшифровать: {message}",
			"status.checkAsrSettings": "проверь настройки ASR",
			"status.audioDecodeTimeout": "Истекло время декодирования аудио. Повтори попытку или сократи запись.",
			"status.audioDecodeUnsupported": "Этот браузер не поддерживает декодирование аудио.",
			"status.downloadStartFailed": "Не удалось начать загрузку",
			"status.downloadCancelled": "Загрузка локальной модели отменена. Её можно продолжить в настройках.",
			"status.downloadStatusFailed": "Не удалось получить состояние загрузки",
			"status.downloadFailed": "❌ Не удалось загрузить локальную модель: {message}",
			"status.audioDecodeEmpty": "Не удалось декодировать аудио. Повтори попытку.",
			"status.localTranscribeFailed": "Локальная расшифровка не удалась",
			"status.recoveryLabel": "Восстановление голосовой расшифровки",
			"status.open": "открыть",
			"status.copy": "Копировать",
			"status.copied": "Скопировано",
			"status.copyManually": "Скопируй вручную",
			"status.discard": "Удалить",
			"status.previewIncomplete": "Голосовой черновик (не завершён)",
			"status.finalNotInserted": "Готовый текст (не вставлен)",
			"status.sessionChanged": "Сеанс переключён или поле ввода недоступно. Скопируй готовый текст вручную.",
			"status.firstUseDownload": "⏳ При первом использовании нужно скачать локальную модель (около 230 МБ, один раз)…",
			"status.localReadyPress": "✅ Локальная модель готова. Нажми ещё раз {hotkey}, чтобы начать говорить.",
			"status.switchingToLocal": "🔁 Браузерное распознавание недоступно, переключаюсь на локальное (при первом использовании потребуется скачать модель около 230 МБ)…",
			"status.switchedToLocalPress": "🔁 Переключено на локальное распознавание. Нажми ещё раз {hotkey}.",
			"language.zh": "Китайский (zh-CN)",
			"language.en": "Английский (en-US)",
			"language.yue": "Кантонский (yue-Hant-HK)",
			"language.ja": "Японский (ja-JP)",
			"language.ko": "Корейский (ko-KR)"
		};

		/** Small labelled select row. */
		function SelectRow({ label, value, options, onChange }) {
			return (0, react_jsx_runtime.jsxs)("div", {
				style: { display: "flex", alignItems: "center", gap: "10px", padding: "8px 0" },
				children: [
					(0, react_jsx_runtime.jsx)("span", {
						style: { flex: "1", color: "var(--dsw-alias-label-primary)", fontSize: "13px" },
						children: label
					}),
					(0, react_jsx_runtime.jsx)("select", {
						value: value,
						onChange: (event) => onChange(event.target.value),
						style: {
							background: "var(--dsw-alias-bg-layer-1)",
							color: "var(--dsw-alias-label-primary)",
							border: "1px solid var(--dsw-alias-border-l2)",
							borderRadius: "8px",
							padding: "4px 8px",
							fontSize: "13px",
							maxWidth: "260px"
						},
						children: options.map((opt) => (0, react_jsx_runtime.jsx)("option", { value: opt.value, children: opt.label }, opt.value))
					})
				]
			});
		}

		/** The settings section shell: renders the registered items. */
		function VoiceScribeSection({ renderSlot }) {
			return (0, react_jsx_runtime.jsx)("div", {
				style: { display: "flex", flexDirection: "column", gap: "12px", padding: "16px 0" },
				children: renderSlot("settings.voiceScribe.item", {})
			});
		}


		/** The main settings row: engine / language / hotkey / polish toggle + cloud-ASR config. */
		function VoiceScribeRow({ t }) {
			// Local re-render tick so changing a select immediately updates the UI
			// (settings live in localStorage; the row re-reads them on each render).
			const [, forceRender] = _react.useState(0);
			const engine = readEngine();
			const language = readLanguage();
			const hotkey = readHotkey();
			const hotkeyIsCustom = typeof hotkey === "string" && hotkey.indexOf(CUSTOM_HOTKEY_PREFIX) === 0;
			const mode = readMode();
			const polishOn = readPolishEnabled();
			const bump = () => forceRender((n) => n + 1);

			// Capture-device state. enumerateDevices() is async and its labels stay
			// EMPTY until the microphone was granted once, so this row never calls
			// getUserMedia by itself (that would light the mic indicator just from
			// opening a settings page) — placeholder names carry that case instead.
			const [deviceId, setDeviceId] = _react.useState(readDeviceId());
			const [devices, setDevices] = _react.useState([]);
			_react.useEffect(() => {
				let alive = true;
				const sync = () => {
					void refreshAudioInputs().then((list) => { if (alive) setDevices(list.slice()); });
				};
				sync();
				const md = navigator.mediaDevices;
				// Headsets and virtual cables come and go: keep the list honest.
				if (md && typeof md.addEventListener === "function") md.addEventListener("devicechange", sync);
				return () => {
					alive = false;
					if (md && typeof md.removeEventListener === "function") md.removeEventListener("devicechange", sync);
				};
			}, []);

			// Custom-hotkey recorder state (used only when "custom" is selected).
			const [customHotkey, setCustomHotkey] = _react.useState(readCustomHotkeyCombo() || "");
			const [capturingHotkey, setCapturingHotkey] = _react.useState(false);
			const [customStatus, setCustomStatus] = _react.useState("");
			const customInputRef = _react.useRef(null);
			// Which option the dropdown shows. The user can pick "custom" and
			// record a combo BEFORE saving it — the stored hotkey only changes
			// on Save, so the dropdown value must NOT be derived from
			// readHotkey() alone (that would snap back to the active preset).
			const [hotkeyChoice, setHotkeyChoice] = _react.useState(hotkeyIsCustom ? "custom" : hotkey);

			/** Save the edited custom combo (validates the free-text input). */
			const saveCustomHotkey = () => {
				const { combo, error } = validateCustomHotkey(customHotkey);
				if (error) { setCustomStatus(t(error)); return; }
				writeJson(HOTKEY_KEY, CUSTOM_HOTKEY_PREFIX + combo);
				setCustomHotkey(combo);
				setCustomStatus(t("hotkey.saved"));
				setCapturingHotkey(false);
				bump();
			};

			// Cloud-ASR config state: an ordered provider chain (tried in order,
			// fail-over to the next on error). Loaded from host on mount.
			const [providers, setProviders] = _react.useState([{ url: "", model: "", key: "", hasKey: false }]);
			const [cloudStatus, setCloudStatus] = _react.useState("");
			// Local offline engine status (model ready / downloading / missing).
			const [localInfo, setLocalInfo] = _react.useState(undefined);
			const [localDownloadPending, setLocalDownloadPending] = _react.useState(false);
			const [localDownloadError, setLocalDownloadError] = _react.useState("");
			const showLocalModel = engine === "local" || engine === "auto";
			// Custom polish prompt (host-side setting; "" = built-in default).
			const [polishPromptText, setPolishPromptText] = _react.useState("");
			const [promptStatus, setPromptStatus] = _react.useState("");
			// Hot-word table status (path / rule count / first parse error).
			const [hotwordsInfo, setHotwordsInfo] = _react.useState(null);
			// Polish model routes (host list-models). The polish gate needs a
			// provider+model pair, and NOTHING used to write it — so the toggle was
			// inert. Default to the first available route when none is saved.
			const [polishRoutes, setPolishRoutes] = _react.useState(null);
			const [polishRouteError, setPolishRouteError] = _react.useState("");

			const polishRouteValue = () => {
				const saved = readPolishModel();
				return saved && saved.provider && saved.model ? JSON.stringify({ provider: saved.provider, model: saved.model }) : "";
			};

			_react.useEffect(() => {
				if (!polishOn) return;
				let cancelled = false;
				void listModels().then((routes) => {
					if (cancelled) return;
					setPolishRoutes(routes);
					const saved = readPolishModel();
					if (saved && saved.provider && saved.model) return;
					const first = routes[0];
					if (first) writeJson(POLISH_MODEL_KEY, { provider: first.provider, model: first.model });
				}).catch(() => {
					if (cancelled) return;
					setPolishRoutes([]);
					setPolishRouteError(t("polish.modelFailed"));
				});
				return () => { cancelled = true; };
			}, [polishOn]);

			_react.useEffect(() => {
				if (!showLocalModel || localDownloadPending) return undefined;
				let cancelled = false;
				let timer = null;
				const poll = async () => {
					const status = await refreshLocalStatus();
					if (cancelled) return;
					setLocalInfo(status);
					if (!status?.modelReady) timer = setTimeout(poll, LOCAL_STATUS_POLL_MS);
				};
				void poll();
				return () => { cancelled = true; clearTimeout(timer); };
			}, [showLocalModel, localDownloadPending]);

			_react.useEffect(() => {
				let cancelled = false;
				void fetchSettings().then((value) => {
					if (cancelled || !value) return;
					if (Array.isArray(value.providers) && value.providers.length > 0) {
						setProviders(value.providers.map((p) => ({
							url: (p && typeof p.url === "string") ? p.url : "",
							model: (p && typeof p.model === "string") ? p.model : "",
							key: "",
							hasKey: !!(p && p.hasKey === true)
						})));
					} else {
						// Back-compat: host without providers view → single legacy group.
						setProviders([{
							url: typeof value.asrUrl === "string" ? value.asrUrl : "",
							key: "",
							hasKey: value.hasKey === true
						}]);
					}
					// Keep the localStorage language in sync with the host default
					// when the user has not chosen one yet.
					if (typeof value.language === "string" && value.language !== "" && readLanguage() === "") {
						writeJson(LANGUAGE_KEY, value.language);
						bump();
					}
					// Custom polish prompt + hot-word table status (host-side).
					if (typeof value.polishPrompt === "string") {
						setPolishPromptText(value.polishPrompt);
					}
					if (value.hotwords && typeof value.hotwords === "object") {
						setHotwordsInfo(value.hotwords);
					}
				}).catch(() => {});
				return () => { cancelled = true; };
			}, []);

			const changeLocalDownload = async (cancel) => {
				setLocalDownloadPending(true);
				setLocalDownloadError("");
				try {
					const action = cancel ? "local-cancel-download" : "local-download";
					const data = await hostCall({ action }, LOCAL_DOWNLOAD_COMMAND_TIMEOUT_MS);
					if (!data?.ok) setLocalDownloadError(t("local.commandFailed"));
				} catch {
					setLocalDownloadError(t("local.commandFailed"));
				} finally {
					setLocalDownloadPending(false);
				}
			};

			// Capture a valid shortcut and leave other keys available to the browser.
			_react.useEffect(() => {
				if (!capturingHotkey) return undefined;
				let pendingMod = null;
				const onCaptureKeyDown = (event) => {
					if (event.repeat || isComposingKey(event)) return;
					if (event.key === "Escape") {
						setCustomHotkey(readCustomHotkeyCombo() || "");
						setCustomStatus("");
						setCapturingHotkey(false);
						return;
					}
					const token = normalizeKeyToken(event.key);
					if (isModifierToken(token)) { pendingMod = token; return; }
					pendingMod = null;
					const { combo, error } = validateEventHotkey(event);
					if (error) { setCustomStatus(t(error)); return; }
					event.preventDefault();
					event.stopPropagation();
					setCustomHotkey(combo);
					setCustomStatus("");
					setCapturingHotkey(false);
				};
				const onCaptureKeyUp = (event) => {
					if (normalizeKeyToken(event.key) === pendingMod) {
						pendingMod = null;
						setCustomStatus(t("hotkey.needsModifier"));
					}
				};
				window.addEventListener("keydown", onCaptureKeyDown, true);
				window.addEventListener("keyup", onCaptureKeyUp, true);
				return () => {
					window.removeEventListener("keydown", onCaptureKeyDown, true);
					window.removeEventListener("keyup", onCaptureKeyUp, true);
				};
			}, [capturingHotkey]);

			// When capture is armed (from the dropdown or the Record button),
			// move focus into the recorder input so the plugin's own hotkey
			// guard (editable, non-composer) applies — otherwise pressing the
			// currently active hotkey (e.g. Alt) would start recording while
			// the user is only trying to record a new one.
			_react.useEffect(() => {
				if (capturingHotkey && customInputRef.current) customInputRef.current.focus();
			}, [capturingHotkey, hotkeyChoice]);

			/** Update one field of the provider at index i. */
			const updateProvider = (i, field, value) => {
				setProviders((prev) => prev.map((p, idx) => idx === i ? { ...p, [field]: value } : p));
			};

			const addProvider = () => {
				setProviders((prev) => prev.length >= MAX_ASR_PROVIDERS ? prev : [...prev, { url: "", model: "", key: "", hasKey: false }]);
			};

			const removeProvider = (i) => {
				setProviders((prev) => prev.length <= 1 ? prev : prev.filter((_, idx) => idx !== i));
			};

			const saveCloud = () => {
				setCloudStatus("");
				// Validate every URL; drop empty rows.
				const chain = [];
				for (const p of providers) {
					const url = (p.url || "").trim();
					if (url === "") continue;
					if (!/^https?:\/\//i.test(url)) {
						setCloudStatus(t("cloud.urlInvalid"));
						return;
					}
					const row = { url, model: (p.model || "").trim() };
					if ((p.key || "").trim() !== "") row.key = p.key.trim();
					chain.push(row);
				}
				if (chain.length === 0) {
					setCloudStatus(t("cloud.urlInvalid"));
					return;
				}
				// Also retire the legacy single-endpoint fields (asrUrl / asrModel /
				// asrApiKey). The host folds them back in as provider #1 whenever they
				// are present, so leaving them behind made every save duplicate row #1
				// until the 4-provider cap filled up with identical endpoints — and
				// "清除已保存 Key" left the folded legacy key still authenticating, so
				// the host kept reporting hasKey: true. A null value deletes the field.
				void saveSettings({ asrProviders: chain, asrUrl: null, asrModel: null, asrApiKey: null }).then((ok) => {
					setCloudStatus(ok ? t("cloud.saved") : t("cloud.failed"));
					if (ok) {
						// Rebuild the edited rows with hasKey from the source
						// of truth: any row that had a key before the save, or
						// received a freshly typed one. (The host keeps old
						// keys for rows saved with an empty key field.)
						setProviders((prev) => {
							const byUrl = new Map(chain.map((c, idx) => [c.url, { c, idx }]));
							return prev.map((p, idx) => {
								const match = byUrl.get((p.url || "").trim());
								const saved = match && match.c ? match.c : null;
								return {
									url: saved ? saved.url : p.url,
									model: saved ? saved.model : p.model,
									key: "",
									hasKey: p.hasKey || !!(saved && saved.key)
								};
							}).filter((p) => p.url !== "");
						});
					}
					bump();
				}).catch(() => {
					setCloudStatus(t("cloud.failed"));
					bump();
				});
			};

			/** Save the custom polish prompt ("" resets to the built-in default). */
			const savePolishPrompt = (value) => {
				setPromptStatus("");
				void saveSettings({ polishPrompt: value }).then((ok) => {
					setPromptStatus(ok ? (value.trim() === "" ? t("prompt.resetDone") : t("prompt.saved")) : t("prompt.failed"));
					bump();
				}).catch(() => {
					setPromptStatus(t("prompt.failed"));
					bump();
				});
			};

			/** Remove the stored ASR keys on the host — keep url/model rows. */
			const clearCloudKey = () => {
				setCloudStatus("");
				// Preserve every row's url+model, blank only the keys (host
				// deletes a key when its string is "" — see set-settings).
				const chain = providers
					.map((p) => ({ url: (p.url || "").trim(), model: (p.model || "").trim(), key: "" }))
					.filter((p) => p.url !== "");
				// Also retire the legacy single-endpoint fields (asrUrl / asrModel /
				// asrApiKey). The host folds them back in as provider #1 whenever they
				// are present, so leaving them behind made every save duplicate row #1
				// until the 4-provider cap filled up with identical endpoints — and
				// "清除已保存 Key" left the folded legacy key still authenticating, so
				// the host kept reporting hasKey: true. A null value deletes the field.
				void saveSettings({ asrProviders: chain, asrUrl: null, asrModel: null, asrApiKey: null }).then((ok) => {
					setCloudStatus(ok ? t("cloud.keyCleared") : t("cloud.failed"));
					if (ok) {
						setProviders((prev) => prev.map((p) => ({ ...p, key: "", hasKey: false })));
						bump();
					}
				}).catch(() => {
					setCloudStatus(t("cloud.failed"));
					bump();
				});
			};

			// Engine-specific inline warning (unsupported Web Speech / missing key).
			// Chrome's Web Speech routes to Google (unreachable on mainland-China
			// networks); Edge routes to Microsoft (works). Steer Chrome users away.
			const isChrome = typeof navigator !== "undefined"
				&& /Chrome\//.test(navigator.userAgent || "")
				&& !/Edg\//.test(navigator.userAgent || "");
			// A key counts as present when the host reports one stored
			// (hasKey) or the user has just typed one into a row.
			const cloudHasKey = providers.some((p) => p.hasKey || (typeof p.key === "string" && p.key.trim() !== ""));
			const engineWarn = engine === "web-speech"
				? (webSpeechSupported()
					? (isChrome ? t("warn.wsChrome") : "")
					: t("warn.wsUnsupported"))
				// Only the cloud engine needs an API key — warning about a
				// missing key on auto/local was plain wrong (both are keyless).
				: (engine === "cloud-asr" ? (cloudHasKey ? "" : t("warn.noKey")) : "");

			/** Polish model picker: routes come from the host list-models action. */
			const polishModelRow = () => {
				if (!polishOn) return null;
				if (polishRoutes !== null && polishRoutes.length === 0) {
					return (0, react_jsx_runtime.jsx)("div", {
						style: { color: "var(--dsw-alias-label-secondary)", fontSize: "12px", padding: "4px 0" },
						children: polishRouteError || t("polish.modelEmpty")
					});
				}
				return (0, react_jsx_runtime.jsx)(SelectRow, {
					label: t("polish.modelTitle"),
					value: polishRouteValue(),
					options: (polishRoutes || []).map((route) => ({
						value: JSON.stringify({ provider: route.provider, model: route.model }),
						label: (route.providerName || route.provider) + " · " + (route.modelName || route.model)
					})),
					onChange: (v) => {
						try {
							const picked = JSON.parse(v);
							if (picked && picked.provider && picked.model) writeJson(POLISH_MODEL_KEY, { provider: picked.provider, model: picked.model });
						} catch { /* ignore malformed value */ }
						bump();
					}
				});
			};

			/** Custom-hotkey recorder row (only rendered while "custom" is selected). */
			const customHotkeyRow = () => {
				if (hotkeyChoice !== "custom") return null;
				return (0, react_jsx_runtime.jsxs)("div", {
					"data-voice-scribe-setting": "1",
					style: { display: "flex", flexDirection: "column", gap: "6px", padding: "8px 0 4px", fontSize: "12px" },
					children: [
						(0, react_jsx_runtime.jsx)("div", {
							style: { color: "var(--dsw-alias-label-secondary)", lineHeight: "18px" },
							children: t("hotkey.customHint")
						}),
						(0, react_jsx_runtime.jsxs)("div", {
							style: { display: "flex", alignItems: "center", gap: "8px" },
							children: [
								(0, react_jsx_runtime.jsx)("input", {
									ref: customInputRef,
									type: "text",
									readOnly: capturingHotkey,
									value: customHotkey,
									placeholder: t(capturingHotkey ? "hotkey.recording" : "hotkey.placeholder"),
									onChange: (event) => { setCustomHotkey(event.target.value); setCustomStatus(""); },
									style: {
										flex: "1",
										minWidth: "140px",
										boxSizing: "border-box",
										background: "var(--dsw-alias-bg-layer-1)",
										color: "var(--dsw-alias-label-primary)",
										border: "1px solid var(--dsw-alias-border-l2)",
										borderRadius: "8px",
										padding: "6px 10px",
										fontSize: "13px",
										fontFamily: "monospace"
									}
								}),
								(0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => {
										if (capturingHotkey) {
											// Cancel: show the still-active saved hotkey again.
											setCustomHotkey(readCustomHotkeyCombo() || "");
											setCapturingHotkey(false);
											return;
										}
										setCustomStatus("");
										setCustomHotkey("");
										setCapturingHotkey(true);
										bump();
										// Focus the recorder input so the plugin's
										// own hotkey guard (editable, non-composer)
										// applies while keys are being captured.
										if (customInputRef.current) customInputRef.current.focus();
									},
									style: {
										background: "transparent",
										color: "var(--dsw-alias-label-secondary)",
										border: "1px solid var(--dsw-alias-border-l2)",
										borderRadius: "8px",
										padding: "6px 12px",
										fontSize: "12px",
										cursor: "pointer",
										whiteSpace: "nowrap"
									},
									children: capturingHotkey ? t("hotkey.recording") : t("hotkey.record")
								}),
								(0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: saveCustomHotkey,
									style: {
										background: "var(--dsw-alias-button-info-fill, #5e6ad2)",
										color: "#fff",
										border: "none",
										borderRadius: "8px",
										padding: "6px 14px",
										fontSize: "13px",
										cursor: "pointer",
										whiteSpace: "nowrap"
									},
									children: t("hotkey.save")
								})
							]
						}),
						customStatus ? (0, react_jsx_runtime.jsx)("div", {
							style: { color: "var(--dsw-alias-label-secondary)", lineHeight: "18px" },
							children: customStatus
						}) : null
					]
				});
			};

			const deviceOptions = [{ value: "", label: t("device.default") }];
			for (let i = 0; i < devices.length; i++) {
				const dev = devices[i];
				deviceOptions.push({
					value: dev.deviceId,
					label: dev.label || String(t("device.unnamed")).replace("{n}", String(i + 1))
				});
			}
			// A saved device that is gone must stay visible: silently snapping the
			// select back to "system default" would hide the very mismatch this row
			// exists to reveal. Only shown once the list has loaded, otherwise an
			// empty list would flash "unavailable" for a perfectly fine device.
			if (deviceId && devices.length > 0 && !devices.some((dev) => dev.deviceId === deviceId)) {
				deviceOptions.push({ value: deviceId, label: t("device.missing") });
			}

			const localModelRow = () => {
				if (!showLocalModel) return null;
				const downloading = localInfo?.downloading === true;
				const cancelled = localInfo?.cancelled === true;
				const progress = localInfo?.progress;
				const percent = progress?.total > 0 ? " " + Math.min(100, Math.floor(100 * progress.done / progress.total)) + "%" : "";
				let status;
				if (localInfo?.modelReady) status = t("local.ready");
				else if (downloading) status = t(cancelled ? "local.cancelling" : "local.downloading") + percent;
				else if (cancelled) status = t("local.paused");
				else if (localInfo?.error) status = t("local.failed") + " · " + localInfo.error;
				else if (localInfo) status = t("local.missing");
				else status = t(localInfo === undefined ? "local.checking" : "local.unavailable");
				const action = downloading ? "local.cancel" : cancelled || progress?.done > 0 ? "local.resume" : "local.download";
				return (0, react_jsx_runtime.jsxs)("div", {
					style: { color: "var(--dsw-alias-label-secondary)", fontSize: "12px", lineHeight: "18px", padding: "2px 0" },
					children: [
						(0, react_jsx_runtime.jsx)("span", { "aria-live": "polite", children: status }),
						localInfo && !localInfo.modelReady ? (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							disabled: localDownloadPending || (downloading && cancelled),
							onClick: () => { void changeLocalDownload(downloading); },
							style: { marginInlineStart: "8px" },
							children: t(action)
						}) : null,
						localDownloadError ? (0, react_jsx_runtime.jsx)("div", { role: "status", children: localDownloadError }) : null
					]
				});
			};

			const children = [
				(0, react_jsx_runtime.jsx)(SelectRow, {
					label: t("engine.title"),
					value: engine,
					options: [
						{ value: "auto", label: t("engine.auto") },
						{ value: "local", label: t("engine.local") },
						{ value: "web-speech", label: t("engine.web-speech") },
						{ value: "cloud-asr", label: t("engine.cloud-asr") }
					],
					onChange: (v) => { writeJson(ENGINE_KEY, v); bump(); }
				}),
				localModelRow(),
				(0, react_jsx_runtime.jsx)(SelectRow, {
					label: t("language.title"),
					value: language,
					options: [
						{ value: "", label: t("language.auto") },
						{ value: "zh-CN", label: t("language.zh") },
						{ value: "en-US", label: t("language.en") },
						{ value: "yue-Hant-HK", label: t("language.yue") },
						{ value: "ja-JP", label: t("language.ja") },
						{ value: "ko-KR", label: t("language.ko") }
					],
					onChange: (v) => { writeJson(LANGUAGE_KEY, v); bump(); }
				}),
				(0, react_jsx_runtime.jsx)("div", {
					style: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", lineHeight: "18px", padding: "0 0 2px" },
					children: t("language.note")
				}),
				(0, react_jsx_runtime.jsx)(SelectRow, {
					label: t("device.title"),
					value: deviceId,
					options: deviceOptions,
					onChange: (v) => { writeDeviceId(v); setDeviceId(v); bump(); }
				}),
				(0, react_jsx_runtime.jsx)("div", {
					style: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", lineHeight: "18px", padding: "0 0 2px" },
					children: activeDeviceLabel
						? String(t("device.note")).replace("{name}", activeDeviceLabel)
						: t("device.noteEmpty")
				}),
				(0, react_jsx_runtime.jsx)(SelectRow, {
					label: t("hotkey.title"),
					value: hotkeyChoice,
					options: [
						{ value: "alt", label: t("hotkey.alt") },
						{ value: "alt-space", label: t("hotkey.alt-space") },
						{ value: "custom", label: t("hotkey.custom") }
					],
					onChange: (v) => {
						if (v === "custom") {
							// Show the recorder without touching storage: a
							// recorded combo only becomes the active hotkey
							// once the user presses Save.
							const existing = readCustomHotkeyCombo();
							setHotkeyChoice("custom");
							setCustomHotkey(existing || "");
							setCustomStatus("");
							setCapturingHotkey(existing ? false : true);
							bump();
							return;
						}
						writeJson(HOTKEY_KEY, v);
						setHotkeyChoice(v);
						setCapturingHotkey(false);
						bump();
					}
				}),
				customHotkeyRow(),
				(0, react_jsx_runtime.jsx)(SelectRow, {
					label: t("mode.title"),
					value: mode,
					options: [
						{ value: "tap", label: t("mode.tap") },
						{ value: "hold", label: t("mode.hold") }
					],
					onChange: (v) => { writeJson(MODE_KEY, v); bump(); }
				}),
				(0, react_jsx_runtime.jsx)(SelectRow, {
					label: t("polish.title"),
					value: polishOn ? "on" : "off",
					options: [
						{ value: "off", label: t("polish.off") },
						{ value: "on", label: t("polish.on") }
					],
					onChange: (v) => { writeJson(POLISH_KEY, v === "on"); bump(); }
				}),
				polishModelRow(),
				polishOn ? (0, react_jsx_runtime.jsxs)("div", {
					style: { marginTop: "4px", padding: "12px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "10px", display: "flex", flexDirection: "column", gap: "6px" },
					children: [
						(0, react_jsx_runtime.jsx)("div", {
							style: { color: "var(--dsw-alias-label-secondary)", fontSize: "12px" },
							children: t("prompt.title")
						}),
						(0, react_jsx_runtime.jsx)("textarea", {
							value: polishPromptText,
							"data-voice-scribe-setting": "1",
							placeholder: t("prompt.placeholder"),
							rows: 4,
							onChange: (event) => { setPolishPromptText(event.target.value); setPromptStatus(""); },
							style: {
								width: "100%",
								minHeight: "76px",
								boxSizing: "border-box",
								resize: "vertical",
								background: "var(--dsw-alias-bg-layer-1)",
								color: "var(--dsw-alias-label-primary)",
								border: "1px solid var(--dsw-alias-border-l2)",
								borderRadius: "8px",
								padding: "6px 10px",
								fontSize: "12px",
								lineHeight: "18px",
								fontFamily: "inherit"
							}
						}),
						(0, react_jsx_runtime.jsxs)("div", {
							style: { display: "flex", alignItems: "center", gap: "10px" },
							children: [
								(0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => savePolishPrompt(polishPromptText),
									style: {
										background: "var(--dsw-alias-button-info-fill, #5e6ad2)",
										color: "#fff",
										border: "none",
										borderRadius: "8px",
										padding: "6px 14px",
										fontSize: "13px",
										cursor: "pointer"
									},
									children: t("cloud.save")
								}),
								(0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => { setPolishPromptText(""); savePolishPrompt(""); },
									style: {
										background: "transparent",
										color: "var(--dsw-alias-label-secondary)",
										border: "1px solid var(--dsw-alias-border-l2)",
										borderRadius: "8px",
										padding: "6px 12px",
										fontSize: "12px",
										cursor: "pointer"
									},
									children: t("prompt.reset")
								}),
								promptStatus ? (0, react_jsx_runtime.jsx)("span", {
									style: { color: "var(--dsw-alias-label-secondary)", fontSize: "12px" },
									children: promptStatus
								}) : null
							]
						})
					]
				}) : null
			];

			// Cloud-ASR config block: an ordered provider chain (each row is
			// tried in order; on error the host falls through to the next).
			if (engine === "cloud-asr") {
				children.push(
					(0, react_jsx_runtime.jsxs)("div", {
						style: {
							marginTop: "10px",
							padding: "12px",
							border: "1px solid var(--dsw-alias-border-l2)",
							borderRadius: "10px",
							display: "flex",
							flexDirection: "column",
							gap: "4px"
						},
						children: [
							(0, react_jsx_runtime.jsx)("div", {
								style: { color: "var(--dsw-alias-label-secondary)", fontSize: "12px", marginBottom: "6px" },
								children: t("cloud.providerTitle")
							}),
							providers.map((p, i) => (0, react_jsx_runtime.jsxs)("div", {
								style: { display: "flex", flexDirection: "column", gap: "2px", padding: "8px", border: "1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.06))", borderRadius: "8px", marginBottom: "6px" },
								children: [
									(0, react_jsx_runtime.jsx)("div", {
										style: { display: "flex", alignItems: "center", gap: "8px" },
										children: [
											(0, react_jsx_runtime.jsx)("span", {
												style: { flex: "0 0 24px", color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", fontWeight: "600" },
												children: "#" + (i + 1)
											}),
											(0, react_jsx_runtime.jsx)("input", {
												type: "text",
												value: p.url,
												placeholder: t("cloud.providerPlaceholderUrl"),
												onChange: (ev) => updateProvider(i, "url", ev.target.value),
												style: {
													flex: "1",
													minWidth: "160px",
													background: "var(--dsw-alias-bg-layer-1)",
													color: "var(--dsw-alias-label-primary)",
													border: "1px solid var(--dsw-alias-border-l2)",
													borderRadius: "8px",
													padding: "6px 10px",
													fontSize: "13px",
													boxSizing: "border-box"
												}
											}),
											providers.length > 1 ? (0, react_jsx_runtime.jsx)("button", {
												type: "button",
												onClick: () => removeProvider(i),
												style: {
													background: "transparent",
													color: "var(--dsw-alias-label-secondary)",
													border: "1px solid var(--dsw-alias-border-l2)",
													borderRadius: "8px",
													padding: "4px 10px",
													fontSize: "12px",
													cursor: "pointer",
													flex: "0 0 auto"
												},
												children: t("cloud.removeProvider")
											}) : null
										]
									}),
									(0, react_jsx_runtime.jsxs)("div", {
										style: { display: "flex", alignItems: "center", gap: "8px" },
										children: [
											(0, react_jsx_runtime.jsx)("input", {
												type: "text",
												value: p.model,
												placeholder: t("cloud.providerPlaceholderModel"),
												onChange: (ev) => updateProvider(i, "model", ev.target.value),
												style: {
													flex: "1",
													minWidth: "120px",
													background: "var(--dsw-alias-bg-layer-1)",
													color: "var(--dsw-alias-label-primary)",
													border: "1px solid var(--dsw-alias-border-l2)",
													borderRadius: "8px",
													padding: "6px 10px",
													fontSize: "13px",
													boxSizing: "border-box"
												}
											}),
											(0, react_jsx_runtime.jsx)("input", {
												type: "password",
												value: p.key,
												placeholder: p.hasKey ? t("cloud.keySet") : t("cloud.key"),
												onChange: (ev) => updateProvider(i, "key", ev.target.value),
												style: {
													flex: "1",
													minWidth: "120px",
													background: "var(--dsw-alias-bg-layer-1)",
													color: "var(--dsw-alias-label-primary)",
													border: "1px solid var(--dsw-alias-border-l2)",
													borderRadius: "8px",
													padding: "6px 10px",
													fontSize: "13px",
													boxSizing: "border-box"
												}
											})
										]
									})
								]
							}, i)),
							(0, react_jsx_runtime.jsxs)("div", {
								style: { display: "flex", alignItems: "center", gap: "10px", marginTop: "6px" },
								children: [
									// Hidden at the cap: the host drops rows past MAX_ASR_PROVIDERS, so
									// anything offered beyond it would silently never run.
									providers.length < MAX_ASR_PROVIDERS ? (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										onClick: addProvider,
										style: {
											background: "transparent",
											color: "var(--dsw-alias-label-secondary)",
											border: "1px dashed var(--dsw-alias-border-l2)",
											borderRadius: "8px",
											padding: "6px 12px",
											fontSize: "13px",
											cursor: "pointer"
										},
										children: t("cloud.addProvider")
									}) : null,
									(0, react_jsx_runtime.jsx)("button", {
										type: "button",
										onClick: saveCloud,
										style: {
											background: "var(--dsw-alias-button-info-fill, #5e6ad2)",
											color: "#fff",
											border: "none",
											borderRadius: "8px",
											padding: "6px 14px",
											fontSize: "13px",
											cursor: "pointer"
										},
										children: t("cloud.save")
									}),
									cloudStatus ? (0, react_jsx_runtime.jsx)("span", {
										style: { color: "var(--dsw-alias-label-secondary)", fontSize: "12px" },
										children: cloudStatus
									}) : null
								]
							})
						]
					})
				);
			}

			// Hot-word replacement table status (host file $DSH_HOME/voice/hot.txt).
			children.push((0, react_jsx_runtime.jsxs)("div", {
				style: { marginTop: "10px", padding: "12px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "10px", display: "flex", flexDirection: "column", gap: "4px" },
				children: [
					(0, react_jsx_runtime.jsx)("div", {
						style: { color: "var(--dsw-alias-label-secondary)", fontSize: "12px", marginBottom: "2px" },
						children: t("hw.title")
					}),
					hotwordsInfo ? (0, react_jsx_runtime.jsx)("div", {
						style: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", lineHeight: "18px" },
						children: hotwordsInfo.error && hotwordsInfo.error !== ""
							? "❌ " + t("hw.error") + "（" + hotwordsInfo.error + "）"
							: (hotwordsInfo.rules > 0 ? "✅ " + String(t("hw.loaded")).replace("{n}", String(hotwordsInfo.rules)) : t("hw.empty"))
					}) : null,
					(0, react_jsx_runtime.jsx)("div", {
						style: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", lineHeight: "18px" },
						children: t("hw.note")
					}),
					hotwordsInfo && hotwordsInfo.path ? (0, react_jsx_runtime.jsx)("div", {
						style: { color: "var(--dsw-alias-label-tertiary)", fontSize: "11px", fontFamily: "monospace", wordBreak: "break-all" },
						children: hotwordsInfo.path
					}) : null
				]
			}, "hotwords-block"));

			if (engineWarn) {
				children.push((0, react_jsx_runtime.jsx)("div", {
					style: { color: "var(--dsw-alias-label-warning, #d97706)", fontSize: "12px", lineHeight: "18px" },
					children: engineWarn
				}));
			}

			children.push((0, react_jsx_runtime.jsx)("div", {
				style: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", lineHeight: "18px" },
				children: t("hint")
			}));

			return (0, react_jsx_runtime.jsx)("div", {
				style: { display: "flex", flexDirection: "column", gap: "2px" },
				children: children
			});
		}

		/**
		 * Microphone button: registered into the composer tool row
		 * (conversation.input.right). Clicking toggles recording; while
		 * mounted it hands the composer's setDraft to the draft channel so
		 * realtime interim results can stream into the composer.
		 */
		function MicrophoneButton({ sessionId, voiceSessionId, input, useInput, inputActions, t: injectedT }) {
			const t = typeof injectedT === "function" ? injectedT : (key) => key;
			const [recState, setRecState] = _react.useState({ recording: false, busy: false });
			// DSH 0.1.2+ hands a session-scope slot entry the useInput snapshot
			// selector hook and NOT a resolved input object: reading input.draft
			// there always answered "" and every transcript then REPLACED the user's
			// draft instead of appending to it. Subscribe to the live draft through
			// the hook and keep it in a ref the recorder can read at any time; the
			// legacy input prop stays supported for older shells.
			const useDraft = typeof useInput === "function" ? useInput : () => undefined;
			const liveDraft = useDraft((state) => (state && typeof state.draft === "string" ? state.draft : undefined));
			const draftRef = _react.useRef("");
			draftRef.current = typeof liveDraft === "string" ? liveDraft : (input && typeof input.draft === "string" ? input.draft : "");
			const useChannelEffect = _react.useLayoutEffect || _react.useEffect;
			useChannelEffect(() => {
				let channel = null;
				// Adopt the composer's draft channel (getDraft/setDraft) so the
				// recorder code can write realtime transcripts without touching
				// the DOM. Set on every render so a changed session re-adopts.
				if (inputActions && typeof inputActions.setDraft === "function") {
					channel = {
						sessionId: sessionId ?? voiceSessionId,
						owner: inputActions,
						getDraft: () => draftRef.current,
						setDraft: (text) => {
							inputActions.setDraft(text);
							// Another speech event can arrive before React renders the new draft.
							draftRef.current = text;
						}
					};
					setDraftChannel(channel);
				}
				// Poll the REAL module state (wsRecording / recording) — the
				// window cache is only a convenience mirror; reading the module
				// variables directly means the button can never go stale.
				const check = () => {
					setRecState({
						recording: wsRecording === true || recording === true,
						busy: busy === true
					});
				};
				check();
				const timer = setInterval(check, 250);
				return () => {
					clearInterval(timer);
					// Release the channel we adopted — after unmount the
					// recorder must not keep writing to a dead composer.
					if (draftChannel === channel) setDraftChannel(null);
				};
			}, [sessionId, voiceSessionId, inputActions, input]);
			// Tap mode: click toggles. Hold mode: pointerdown starts, pointerup
			// / pointerleave ends — the button mirrors the keyboard gesture.
			const holdMode = readMode() === "hold";
			const activeHotkey = readHotkey();
			// The tooltip keeps the original "Alt"-suffixed string for the
			// default preset and shows the real combo for any other hotkey.
			let label;
			if (recState.recording) label = t("mic.recording");
			else if (recState.busy) label = t("mic.transcribing");
			else if (holdMode) label = t("mic.tooltipHold");
			else if (activeHotkey === "alt") label = t("mic.tooltip");
			else label = t("mic.tooltip").replace(/[（(]Alt[）)]/, "(" + hotkeyDisplay(activeHotkey) + ")");
			const color = recState.recording ? "#e5484d" : "var(--dsw-alias-label-secondary)";
			const pressProps = holdMode ? {
				onPointerDown: (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
					beginHold();
				},
				onPointerUp: (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
					endHold();
				},
				onPointerLeave: () => endHold()
			} : {
				onClick: (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
					toggleRecording();
				}
			};
			return (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				title: label,
				"aria-label": label,
				...pressProps,
				style: {
					display: "inline-flex",
					alignItems: "center",
					justifyContent: "center",
					width: "32px",
					height: "32px",
					padding: "0",
					background: "transparent",
					border: "1px solid var(--dsw-alias-border-l2)",
					borderRadius: "8px",
					cursor: "pointer",
					color,
					flex: "0 0 auto"
				},
				children: (0, react_jsx_runtime.jsx)("svg", {
					width: "16",
					height: "16",
					viewBox: "0 0 24 24",
					fill: "none",
					stroke: "currentColor",
					strokeWidth: "2",
					strokeLinecap: "round",
					strokeLinejoin: "round",
					children: (0, react_jsx_runtime.jsxs)("g", {
						children: [
							(0, react_jsx_runtime.jsx)("path", { d: "M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" }),
							(0, react_jsx_runtime.jsx)("path", { d: "M19 10v2a7 7 0 0 1-14 0v-2" }),
							(0, react_jsx_runtime.jsx)("line", { x1: "12", y1: "19", x2: "12", y2: "22" })
						]
					})
				})
			});
		}

		/** Register the composer microphone button (conversation.input.right). */
		function registerMicButton(ctx) {
			ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
				name: "conversation.input.right",
				id: "dsh-voice-scribe-mic",
				order: 30,
				locale: SETTINGS_NS,
				inject: (sessionId) => ({
					voiceSessionId: typeof sessionId === "string" ? sessionId : undefined,
					t: ctx.locale.bind(SETTINGS_NS)
				})
			}, MicrophoneButton));
		}

		/**
		 * Register the settings section + row. Called from apply once the
		 * slots / locale services are available.
		 */
		function registerSettings(ctx) {
			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: SETTINGS_SECTION_ID,
				order: 30,
				// A thunk (not a fixed string) so the settings nav label follows the
				// UI locale: the shell resolves it through resolveSlotLabel on every
				// read, and re-reads it on each locale-revision bump.
				label: () => ctx.locale.bind(SETTINGS_NS)("section.title"),
				locale: SETTINGS_NS,
				children: { "settings.voiceScribe.item": {
					kind: "list",
					scope: "root"
				} }
			}, VoiceScribeSection));

			ctx.slots.inject("settings.voiceScribe.item", () => ctx.slots.register({
				name: "settings.voiceScribe.item",
				id: SETTINGS_SECTION_ID,
				order: 10,
				locale: SETTINGS_NS
			}, VoiceScribeRow));
		}
		//#endregion

		//#region plugin contract
		/** Required services: slots/locale for the settings section, plus the DOM. */
		const inject = ["slots", "locale"];

		/**
		 * Client loader entry: mount the hotkey while the plugin is active,
		 * register the settings section, and tear everything down on dispose.
		 */
		function apply(ctx) {
			ctx.effect(() => {
				boot();
				return () => unmountHotkey();
			}, "dsh-voice-scribe: hotkey");

			// Composer microphone button (best-effort: only DSH shells that
			// expose the conversation.input.right slot get the button; the
			// Alt hotkey still works everywhere).
			try {
				ctx.effect(() => {
					registerMicButton(ctx);
					return () => {};
				}, "dsh-voice-scribe: mic button");
			} catch (error) {
				console.warn("[dsh-voice-scribe] mic button registration skipped:", error && error.message ? error.message : error);
			}

			// Settings section + row (best-effort; never take the plugin down).
			// The locale namespace lives in the LONG-LIVED locale service, so its
			// disposer must ride THIS fiber. Dropping it (the pre-0.5.1 shape) made
			// the second apply() throw `locale namespace "settings.voiceScribe"
			// already has locale "zh"`; the catch below then swallowed it and the
			// whole settings page vanished until a full page reload. That second
			// apply is not hypothetical: DSH disposes and re-applies a client
			// plugin whenever its bundle or the client graph changes
			// (dsh-client-hmr → entries.reload), and the plugin manager toggles.
			// A separate effect (not one callback that registers both) keeps the
			// namespace releasable even if the section registration itself throws.
			try {
				ctx.effect(() => {
					const dispose = ctx.locale.register(SETTINGS_NS, settingsLocale);
					statusTranslate = ctx.locale.bind(SETTINGS_NS);
					return () => {
						statusTranslate = (key) => key;
						dispose();
					};
				}, "dsh-voice-scribe: locale");
				ctx.effect(() => {
					registerSettings(ctx);
					return () => {};
				}, "dsh-voice-scribe: settings");
			} catch (error) {
				console.warn("[dsh-voice-scribe] settings registration skipped:", error && error.message ? error.message : error);
			}
		}
		//#endregion

		module.exports = {
			apply,
			inject,
			boot,
			toggleRecording,
			readHotkey,
			readMode,
			readLanguage,
			readPolishEnabled,
			readPolishModel,
			readEngine,
			webSpeechSupported,
			HOTKEYS,
			CUSTOM_HOTKEY_PREFIX,
			parseHotkeyCombo,
			parseHotkey,
			canonicalComboText,
			serializeEventKey,
			hotkeyDisplay,
			matchesHotkey,
			matchesHoldRelease,
			DEFAULT_ASR_URL,
			DEFAULT_ASR_MODEL,
			readDeviceId,
			writeDeviceId,
			// Capture-device helpers are pure (storage / string math only) and are
			// exported for the offline tests.
			audioConstraints,
			shortDeviceLabel,
			silenceHint,
			// Composer-editor helpers are exported for the offline behavioural
			// tests (they are pure DOM adapters with no plugin state).
			findComposerEditor,
			readEditorText,
			writeEditorText,
			insertIntoComposer,
			isComposerEditable,
			appendSpeechSegment,
			draftText,
			setDraftText,
			setDraftChannel,
			writePreviewSpan,
			resetPreviewState,
			commitTranscript,
			rollbackPreview
		};
		return module.exports;
	}
});
