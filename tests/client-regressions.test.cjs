// Browser recording regressions: exercise the real bundle without hardware/network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8');
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

function browser(options = {}) {
  const timers = new Map();
  let nextTimer = 0;
  const storage = new Map([
    ['dsh-voice-input:engine-migrated-v2', 'true'],
    ['dsh-voice-input:engine', JSON.stringify(options.engine || 'web-speech')],
    ['dsh-voice-input:mode', JSON.stringify(options.mode || 'tap')],
  ]);
  if (options.polish) {
    storage.set('dsh-voice-input:polish', 'true');
    storage.set('dsh-voice-input:polish-model', JSON.stringify({ provider: 'p', model: 'm' }));
  }
  const recognizers = [];
  class Recognition {
    constructor() { recognizers.push(this); this.aborts = 0; this.stops = 0; }
    start() {}
    stop() { this.stops++; if (options.speechStopThrows) throw new Error('inactive'); }
    abort() { this.aborts++; }
    result(...segments) {
      const results = segments.map(([text, isFinal]) => Object.assign([{ transcript: text }], { isFinal }));
      this.onresult?.({ resultIndex: 0, results });
    }
    end() { this.onend?.(); }
  }
  const tracks = [{ label: 'Mock microphone', stops: 0, stop() { this.stops++; } }];
  const stream = { getTracks: () => tracks, getAudioTracks: () => tracks };
  const recorders = [];
  class Recorder {
    static isTypeSupported() { return true; }
    constructor() { this.mimeType = 'audio/webm'; this.state = 'inactive'; this.stops = 0; recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() {
      this.stops++;
      if (this.state === 'inactive') throw new Error('inactive');
      this.state = 'inactive';
      if (options.autoStop !== false) queueMicrotask(() => this.onstop?.());
    }
    data(size = 400) { this.ondataavailable?.({ data: new Blob([new Uint8Array(size)]) }); }
    end() { this.onstop?.(); }
  }
  const elements = [];
  const document = {
    activeElement: options.composerFocused
      ? { tagName: 'TEXTAREA', closest: (selector) => selector === '[data-composer-card]' ? {} : null }
      : null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => {
      const el = { style: {}, textContent: '', setAttribute() {}, appendChild() {}, remove() {} };
      elements.push(el);
      return el;
    },
    body: { contains: () => true, appendChild() {} },
  };
  const requests = [];
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ body, signal: init.signal });
    const data = options.fetch
      ? await options.fetch(body, init)
      : { ok: true, text: body.action === 'apply-hotwords' ? body.text : 'recognized', value: {} };
    return { ok: true, json: async () => data };
  };
  const windowEvents = new EventTarget();
  const window = {
    SpeechRecognition: Recognition,
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    __ModuleLoader__: { load: (registration) => { window.registration = registration; } },
  };
  if (options.engine === 'local') {
    window.AudioContext = class {
      async decodeAudioData() {
        return { sampleRate: 16000, getChannelData: () => new Float32Array([0.25]) };
      }
      async close() {}
    };
  }
  const instrumented = source.replace('module.exports = {', `module.exports = {
    __test: {
      startWebSpeech, stopWebSpeech, startRecording, stopRecording, onWindowBlur,
      toggleRecording, beginHold, endHold, mountHotkey, unmountHotkey, polish, ensureLocalModel,
      state: () => ({ wsRecording, recording, recordingStopping, busy, startPending, holdActive, recordingEngine }),
      setLocalReady: (value) => { localReady = value; },
    },`);
  const context = vm.createContext({
    window, document,
    navigator: { clipboard: options.clipboard, language: 'en-US', mediaDevices: { getUserMedia: options.getUserMedia || (async () => stream) } },
    console, URL, Blob, AbortController, btoa, MediaRecorder: Recorder,
    FileReader: class {
      readAsDataURL() {
        this.result = 'data:audio/webm;base64,YXVkaW8=';
        if (options.readerDelay) void options.readerDelay.then(() => this.onload());
        else queueMicrotask(() => this.onload());
      }
    },
    fetch,
    setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearInterval: (id) => timers.delete(id),
  });
  vm.runInContext(instrumented, context, { filename: 'lib/client.js' });
  const face = window.registration.factory(() => ({}));
  let draft = options.draft ?? 'draft';
  face.setDraftChannel({ getDraft: () => draft, setDraft: (text) => { draft = text; } });
  return {
    elements, face, state: face.__test.state, api: face.__test, storage, recognizers, recorders, tracks, stream, requests,
    get draft() { return draft; }, set draft(text) { draft = text; },
    get status() { return elements.find((el) => el.id === 'dsh-voice-input-status')?.textContent || ''; },
    key(type, key, fields = {}) {
      const event = Object.assign(new Event(type, { cancelable: true }), {
        key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...fields,
      });
      windowEvents.dispatchEvent(event);
      return event;
    },
    fire(ms) {
      const entries = [...timers].filter(([, timer]) => timer.ms === ms);
      assert.ok(entries.length, `expected an active ${ms}ms timer`);
      for (const [id, timer] of entries) { timers.delete(id); timer.fn(); }
    },
  };
}

test('Web Speech keeps finalized speech and every unfinished segment on stop', async () => {
  const b = browser();
  assert.equal(b.api.startWebSpeech(), true);
  const rec = b.recognizers[0];
  rec.result(['first sentence', true], ['second', false], ['part', false]);
  assert.equal(b.draft, 'draft first sentence second part');
  b.api.stopWebSpeech();
  rec.end();
  await flush();
  assert.equal(b.draft, 'draft first sentence second part');
  assert.equal(b.state().busy, false);
});

test('Web Speech rebuilds changing results without duplicating previous finals', async () => {
  const b = browser({ draft: '' });
  b.api.startWebSpeech();
  const rec = b.recognizers[0];
  rec.result(['hello', true], ['wor', false]);
  rec.result(['hello', true], ['world', true]);
  rec.end();
  await flush();
  assert.equal(b.draft, 'hello world');
});

test('typing before the first speech preview preserves the user draft', async () => {
  const b = browser();
  b.api.startWebSpeech();
  b.draft = 'typed before result';
  b.recognizers[0].result(['spoken', false]);
  assert.equal(b.draft, 'typed before result');
  b.recognizers[0].end();
  await flush();
  assert.equal(b.draft, 'typed before result spoken');
});

test('Web Speech final replaces the preview and keeps the text typed after it', async () => {
  const b = browser({ draft: '' });
  b.api.startWebSpeech();
  const rec = b.recognizers[0];
  rec.result(['今天天气', false]);
  assert.equal(b.draft, '今天天气');
  b.draft += '不错';
  rec.result(['今天天气不错，我们出去走走吧。', true]);
  assert.equal(b.draft, '今天天气不错');
  rec.end();
  await flush();
  assert.equal(b.draft, '今天天气不错，我们出去走走吧。不错');
});

test('a lagging draft channel can still show the previous, longer preview', async () => {
  const b = browser();
  let visibleDraft = b.draft;
  let pendingDraft;
  b.face.setDraftChannel({ getDraft: () => visibleDraft, setDraft: (text) => { pendingDraft = text; } });
  b.api.startWebSpeech();
  const rec = b.recognizers[0];
  rec.result(['long preview', false]);
  visibleDraft = pendingDraft;
  rec.result(['long', true]);
  assert.equal(pendingDraft, 'draft long');
  visibleDraft += '\ntyped suffix';
  rec.end();
  await flush();
  assert.equal(pendingDraft, 'draft long\ntyped suffix');
});

test('cancelling a preview removes the hypothesis and keeps the text after it', () => {
  const b = browser();
  b.api.startWebSpeech();
  const rec = b.recognizers[0];
  rec.result(['partial', false]);
  b.draft += '\nmy note';
  b.api.onWindowBlur();
  rec.end();
  assert.equal(b.draft, 'draft\nmy note');
});

test('Web Speech sends only the final text for hotwords before optional polish', async () => {
  const hotwords = deferred();
  const b = browser({
    polish: true,
    fetch: ({ action }) => action === 'apply-hotwords' ? hotwords.promise : { ok: false },
  });
  b.api.startWebSpeech();
  b.recognizers[0].result(['deep see', false]);
  b.recognizers[0].result(['deep seek', true]);
  assert.equal(b.requests.length, 0);
  b.recognizers[0].end();
  assert.equal(b.state().busy, true);
  assert.deepEqual(b.requests[0].body, { action: 'apply-hotwords', text: 'deep seek' });
  hotwords.resolve({ ok: true, text: 'DeepSeek' });
  await new Promise(setImmediate);
  assert.deepEqual(b.requests[1].body, { action: 'polish', text: 'DeepSeek', provider: 'p', model: 'm' });
  assert.equal(b.draft, 'draft DeepSeek');
  assert.equal(b.state().busy, false);
});

test('Web Speech keeps the raw transcript when the hotword request fails', async () => {
  const b = browser({ fetch: () => { throw new Error('host unreachable'); } });
  b.api.startWebSpeech();
  b.recognizers[0].result(['browser transcript', true]);
  b.recognizers[0].end();
  await flush();
  assert.equal(b.draft, 'draft browser transcript');
  assert.equal(b.state().busy, false);
});

test('local ASR final replaces its realtime preview in an edited composer', async () => {
  let transcriptions = 0;
  const b = browser({
    engine: 'local',
    fetch: () => ({ ok: true, text: ++transcriptions === 1 ? '预览' : '最终文本' }),
  });
  await b.api.startRecording();
  b.recorders[0].data();
  b.fire(3000);
  await new Promise(setImmediate);
  assert.equal(b.draft, 'draft 预览');
  b.draft += '\n补充内容';
  b.api.stopRecording();
  await new Promise(setImmediate);
  assert.equal(b.draft, 'draft 最终文本\n补充内容');
  assert.deepEqual(b.requests.map(({ body }) => body.action), ['local-transcribe', 'local-transcribe']);
});

test('unsafe saved custom hotkeys leave typing and editing shortcuts to the composer', () => {
  const b = browser({ composerFocused: true });
  b.api.mountHotkey();
  const cases = [
    ['v', 'v'],
    ['space', ' '],
    ['shift', 'Shift', { shiftKey: true }],
    ['ctrl', 'Control', { ctrlKey: true }],
    ['shift+v', 'V', { shiftKey: true }],
    ...['c', 'v', 'x', 'z', 'a', 'f'].map((key) => ['control+' + key, key, { ctrlKey: true }]),
    ['shift+ctrl+v', 'V', { ctrlKey: true, shiftKey: true }],
    ['command+z', 'z', { metaKey: true }],
    ['shift+cmd+v', 'V', { metaKey: true, shiftKey: true }],
    ['f5', 'F5'],
    ['f12', 'F12'],
    ['esc', 'Escape'],
    ['shift+enter', 'Enter', { shiftKey: true }],
  ];
  for (const [combo, key, fields] of cases) {
    b.storage.set('dsh-voice-input:hotkey', JSON.stringify('custom:' + combo));
    assert.equal(b.face.canonicalComboText(combo), '', combo);
    assert.equal(b.face.readHotkey(), 'alt', combo);
    const event = b.key('keydown', key, fields);
    assert.equal(b.face.serializeEventKey(event), null, combo);
    assert.equal(event.defaultPrevented, false, combo);
  }
  assert.equal(b.recognizers.length, 0);
  assert.equal(b.face.parseHotkey('custom:alt'), null);
});

test('presets and an available function key still trigger while the composer has focus', () => {
  for (const [hotkey, key, fields] of [
    ['alt', 'Alt', { altKey: true }],
    ['alt-space', ' ', { altKey: true }],
    ['custom:f8', 'F8'],
  ]) {
    const b = browser({ composerFocused: true });
    b.storage.set('dsh-voice-input:hotkey', JSON.stringify(hotkey));
    b.api.mountHotkey();
    assert.equal(b.key('keydown', key, fields).defaultPrevented, true, hotkey);
    assert.equal(b.recognizers.length, 1, hotkey);
  }
});

test('a custom hold shortcut matches exact modifiers and leaves IME and AltGr alone', () => {
  const b = browser({ mode: 'hold', composerFocused: true });
  const combo = b.face.canonicalComboText(' J + Option + Control ');
  assert.equal(combo, 'ctrl+alt+j');
  b.storage.set('dsh-voice-input:hotkey', JSON.stringify('custom:' + combo));
  b.api.mountHotkey();
  const mods = { ctrlKey: true, altKey: true };
  assert.equal(b.key('keydown', 'j', { ...mods, shiftKey: true }).defaultPrevented, false);
  assert.equal(b.key('keydown', 'j', { ...mods, isComposing: true }).defaultPrevented, false);
  assert.equal(b.key('keydown', 'j', { ...mods, getModifierState: (name) => name === 'AltGraph' }).defaultPrevented, false);
  assert.equal(b.recognizers.length, 0);
  const event = b.key('keydown', 'j', mods);
  assert.equal(b.face.serializeEventKey(event), combo);
  assert.equal(event.defaultPrevented, true);
  assert.equal(b.recognizers.length, 1);
  assert.equal(b.key('keyup', 'Control', { altKey: true }).defaultPrevented, true);
  assert.equal(b.recognizers[0].stops, 1);
});

test('a cancelled Web Speech take is rolled back by the missing-onend watchdog', () => {
  const b = browser();
  b.api.startWebSpeech();
  b.recognizers[0].result(['unwanted speech', false]);
  b.api.onWindowBlur();
  b.fire(12_000);
  assert.equal(b.draft, 'draft');
  assert.equal(b.status, 'status.cancelled');
  assert.equal(b.recognizers[0].aborts, 1);
  assert.equal(b.state().wsRecording, false);
});

test('an errored Web Speech take never commits its partial text on watchdog expiry', () => {
  const b = browser();
  b.api.startWebSpeech();
  b.recognizers[0].result(['partial', false]);
  b.recognizers[0].onerror({ error: 'not-allowed' });
  b.api.stopWebSpeech();
  b.fire(12_000);
  assert.equal(b.draft, 'draft');
  assert.equal(b.status, 'status.permissionDenied');
});

test('late events from a timed-out recognizer cannot end or edit the next take', async () => {
  const b = browser();
  b.api.startWebSpeech();
  const old = b.recognizers[0];
  old.result(['first', true]);
  b.api.stopWebSpeech();
  b.fire(12_000);
  await flush();
  assert.equal(b.draft, 'draft first');
  b.api.startWebSpeech();
  old.result(['stale', false]);
  old.end();
  assert.equal(b.state().wsRecording, true);
  b.recognizers[1].result(['second', true]);
  b.recognizers[1].end();
  await flush();
  assert.equal(b.draft, 'draft first second');
});

test('a throwing Web Speech stop uses cancellation handling', () => {
  const b = browser({ speechStopThrows: true });
  b.api.startWebSpeech();
  b.recognizers[0].result(['unwanted', false]);
  b.api.onWindowBlur();
  assert.equal(b.draft, 'draft');
  assert.equal(b.status, 'status.cancelled');
  assert.equal(b.state().wsRecording, false);
});

test('a settings change stops the active capture and retains its cloud engine', async () => {
  const b = browser({ engine: 'cloud-asr' });
  await b.api.startRecording();
  b.recorders[0].data();
  b.storage.set('dsh-voice-input:engine', '"local"');
  b.face.toggleRecording();
  await flush();
  assert.equal(b.recorders[0].stops, 1);
  assert.equal(b.state().recording, false);
  assert.deepEqual(b.requests.map(({ body }) => body.action), ['transcribe']);
  assert.equal(b.draft, 'draft recognized');
});

test('switching from MediaRecorder to Web Speech still stops the live microphone', async () => {
  const b = browser({ engine: 'cloud-asr' });
  await b.api.startRecording();
  b.storage.set('dsh-voice-input:engine', '"web-speech"');
  b.face.toggleRecording();
  await flush();
  assert.equal(b.recognizers.length, 0);
  assert.equal(b.recorders[0].stops, 1);
  assert.equal(b.tracks[0].stops, 1);
});

test('a second tap while MediaRecorder stop is queued cannot reopen or double-stop capture', async () => {
  const b = browser({ engine: 'cloud-asr', autoStop: false });
  await b.api.startRecording();
  b.recorders[0].data();
  b.face.toggleRecording();
  b.face.toggleRecording();
  assert.equal(b.recorders[0].stops, 1);
  assert.equal(b.state().busy, true);
  b.recorders[0].end();
  await flush();
  assert.equal(b.state().busy, false);
  assert.equal(b.draft, 'draft recognized');
});

test('a missing MediaRecorder stop event releases the mic and transcribes exactly once', async () => {
  const b = browser({ engine: 'cloud-asr', autoStop: false });
  await b.api.startRecording();
  const record = b.recorders[0];
  const lateStop = record.onstop;
  const lateData = record.ondataavailable;
  record.data();
  b.api.stopRecording();
  b.fire(12_000);
  assert.equal(b.tracks[0].stops, 1);
  await flush();
  assert.equal(b.state().busy, false);
  assert.equal(b.draft, 'draft recognized');
  await b.api.startRecording();
  lateData({ data: new Blob([new Uint8Array(400)]) });
  lateStop();
  assert.equal(b.state().recording, true);
  b.api.stopRecording();
  b.fire(12_000);
  await flush();
  assert.equal(b.requests.length, 1);
  assert.equal(b.state().busy, false);
  assert.equal(b.status, 'status.recordingTooShort');
});

test('an automatic model download keeps polling past ten minutes and observes cancellation', async () => {
  let cancelled = false;
  const b = browser({ fetch: ({ action }) => action === 'local-download'
    ? { ok: true, started: true }
    : { ok: true, value: { downloading: !cancelled, cancelled, modelReady: false } } });
  const download = b.api.ensureLocalModel();
  await new Promise(setImmediate);
  for (let poll = 0; poll < 205; poll++) {
    b.fire(3000);
    await new Promise(setImmediate);
  }
  cancelled = true;
  b.fire(3000);
  assert.equal(await download, false);
  assert.equal(b.status, 'status.downloadCancelled');
});

test('transcription in flight blocks a new take and preserves the old baseline', async () => {
  const result = deferred();
  const b = browser({ engine: 'cloud-asr', fetch: () => result.promise });
  await b.api.startRecording();
  b.recorders[0].data();
  b.api.stopRecording();
  await flush();
  assert.equal(b.state().busy, true);
  b.face.toggleRecording();
  b.api.beginHold();
  assert.equal(b.recorders.length, 1);
  assert.equal(b.state().holdActive, false);
  result.resolve({ ok: true, text: 'final text' });
  await flush();
  assert.equal(b.draft, 'draft final text');
});

test('blank polish responses preserve the complete transcript', async () => {
  const b = browser({ fetch: async () => ({ ok: true, text: '   ' }) });
  assert.equal(await b.api.polish('raw transcript', 'p', 'm'), 'raw transcript');
});

test('disposing a Web Speech plugin aborts capture and restores its untouched preview', () => {
  const b = browser();
  b.api.startWebSpeech();
  const rec = b.recognizers[0];
  rec.result(['preview', false]);
  const lateEnd = rec.onend;
  b.api.unmountHotkey();
  lateEnd();
  assert.equal(rec.aborts, 1);
  assert.equal(b.draft, 'draft');
  assert.equal(b.state().wsRecording, false);
});

test('disposing MediaRecorder immediately stops its tracks and suppresses the queued onstop', async () => {
  const b = browser({ engine: 'cloud-asr', autoStop: false });
  await b.api.startRecording();
  b.recorders[0].data();
  b.api.unmountHotkey();
  b.recorders[0].end();
  await flush();
  assert.equal(b.tracks[0].stops, 1);
  assert.equal(b.state().recording, false);
  assert.equal(b.requests.length, 0);
  assert.equal(b.draft, 'draft');
});

test('disposing during transcription aborts the host request and ignores a late response', async () => {
  const result = deferred();
  const b = browser({ engine: 'cloud-asr', fetch: () => result.promise });
  await b.api.startRecording();
  b.recorders[0].data();
  b.api.stopRecording();
  await flush();
  b.api.unmountHotkey();
  assert.equal(b.requests[0].signal.aborted, true);
  result.resolve({ ok: true, text: 'late response' });
  await flush();
  assert.equal(b.draft, 'draft');
  assert.equal(b.state().busy, false);
});

test('disposing during polish never inserts the raw fallback into the retired composer', async () => {
  const result = deferred();
  const b = browser({ polish: true, fetch: ({ action, text }) => action === 'polish' ? result.promise : { ok: true, text } });
  b.api.startWebSpeech();
  b.recognizers[0].result(['raw text', true]);
  b.recognizers[0].end();
  await flush();
  assert.equal(b.state().busy, true);
  assert.equal(b.api.startWebSpeech(), false);
  b.api.unmountHotkey();
  result.resolve({ ok: true, text: 'polished text' });
  await flush();
  assert.equal(b.draft, 'draft');
  assert.equal(b.requests.find(({ body }) => body.action === 'polish').signal.aborted, true);
});

test('blurring while hold-mode permission is pending releases the gesture and the eventual stream', async () => {
  const permission = deferred();
  const b = browser({ engine: 'cloud-asr', mode: 'hold', getUserMedia: () => permission.promise });
  b.api.beginHold();
  b.api.onWindowBlur();
  assert.equal(b.state().holdActive, false);
  permission.resolve(b.stream);
  await flush();
  assert.equal(b.tracks[0].stops, 1);
  assert.equal(b.recorders.length, 0);
  assert.equal(b.state().startPending, false);
});

test('disposal during audio encoding does not begin a new host request afterwards', async () => {
  const reader = deferred();
  const b = browser({ engine: 'cloud-asr', readerDelay: reader.promise });
  await b.api.startRecording();
  b.recorders[0].data();
  b.api.stopRecording();
  await flush();
  b.api.unmountHotkey();
  reader.resolve();
  await flush();
  assert.equal(b.requests.length, 0);
  assert.equal(b.draft, 'draft');
});

test('cancelling a pending unavailable device does not open a fallback microphone request', async () => {
  const permission = deferred();
  let calls = 0;
  const b = browser({ engine: 'cloud-asr', getUserMedia: () => { calls++; return permission.promise; } });
  b.face.writeDeviceId('unplugged');
  const start = b.api.startRecording();
  b.api.onWindowBlur();
  permission.reject(Object.assign(new Error('device gone'), { name: 'OverconstrainedError' }));
  assert.equal(await start, false);
  assert.equal(calls, 1);
  assert.equal(b.state().startPending, false);
    assert.equal(b.status, 'status.cancelled');
});

function attach(b, sessionId, value) {
  const draft = { value };
  b.face.setDraftChannel({ sessionId, getDraft: () => draft.value, setDraft: text => { draft.value = text; } });
  return draft;
}
const recovered = b => b.elements.filter(el => el.readOnly).map(el => el.value);

for (const engine of ['local', 'cloud-asr']) {
  test(engine + ': final cannot move to another session with an identical draft', async () => {
    const gate = deferred();
    const b = browser({ engine, fetch: () => gate.promise });
    const a = attach(b, 'A', 'same');
    await b.api.startRecording();
    b.recorders[0].data();
    b.api.stopRecording();
    await new Promise(setImmediate);
    const other = attach(b, 'B', 'same');
    gate.resolve({ ok: true, text: 'private' });
    await new Promise(setImmediate);
    assert.equal(a.value, 'same');
    assert.equal(other.value, 'same');
    assert.deepEqual(recovered(b), ['private']);
    assert.equal(b.state().busy, false);
  });
}

test('Web Speech never previews or rolls back another session, even with the same prefix', () => {
  const b = browser();
  const a = attach(b, 'A', '');
  b.api.startWebSpeech();
  const rec = b.recognizers[0];
  rec.result(['one', false]);
  const other = attach(b, 'B', a.value);
  rec.result(['two', false]);
  b.api.onWindowBlur();
  rec.end();
  assert.equal(other.value, 'one');
  assert.deepEqual(recovered(b), []);
});

test('same-session re-render allows final; switching away and back during polish requires manual copy', async () => {
  for (const switchAway of [false, true]) {
    const gate = deferred();
    const b = browser({ polish: true, fetch: ({action, text}) => action === 'polish' ? gate.promise : {ok:true, text} });
    const a = attach(b, 'A', '');
    b.api.startWebSpeech();
    b.recognizers[0].result(['raw', true]);
    b.recognizers[0].end();
    await flush();
    b.face.setDraftChannel(null);
    if (switchAway) attach(b, 'B', a.value);
    const current = attach(b, 'A', a.value);
    gate.resolve({ok:true, text:'final'});
    await flush();
    assert.equal(current.value, switchAway ? 'raw' : 'final');
    assert.deepEqual(recovered(b), switchAway ? ['final'] : []);
  }
});

test('explicit recorder stop survives blur and duplicate end events', async () => {
  const b = browser({engine:'local', autoStop:false});
  await b.api.startRecording();
  const rec = b.recorders[0];
  rec.data();
  b.api.stopRecording();
  b.api.onWindowBlur();
  rec.end();
  rec.end();
  await new Promise(setImmediate);
  assert.equal(b.requests.length, 1);
  assert.equal(b.draft, 'draft recognized');
});

test('explicit Web Speech stop survives blur and includes the last result', async () => {
  const b = browser();
  b.api.startWebSpeech();
  b.api.stopWebSpeech();
  b.api.onWindowBlur();
  b.recognizers[0].result(['last', true]);
  b.recognizers[0].end();
  await flush();
  assert.equal(b.draft, 'draft last');
});

test('failed final saves only speech, separately from typed text, until copy or discard', async () => {
  let calls = 0;
  const copied = [];
  const b = browser({engine:'local', clipboard:{writeText: t => copied.push(t)},
    fetch: () => ++calls === 1 ? {ok:true, text:'partial'} : {ok:false}});
  await b.api.startRecording();
  b.recorders[0].data();
  b.fire(3000);
  await new Promise(setImmediate);
  b.draft += ' typed';
  b.api.stopRecording();
  await new Promise(setImmediate);
  assert.equal(b.draft, 'draft typed');
  assert.deepEqual(recovered(b), ['partial']);
  assert.deepEqual(copied, []);
  await b.elements.find(el => el.textContent === 'status.copy').onclick();
  assert.deepEqual(copied, ['partial']);
  b.elements.find(el => el.textContent === 'status.discard').onclick();
  assert.deepEqual(recovered(b), ['']);
});

for (const cancel of ['blur', 'timeout', 'tap', 'hold', 'switch', 'dispose']) {
  test('permission ' + cancel + ' releases the lock before a late stream arrives', async () => {
    const first = deferred(), second = deferred();
    let calls = 0, stopped = 0;
    const b = browser({engine:'cloud-asr', getUserMedia: () => ++calls === 1 ? first.promise : second.promise});
    if (cancel === 'hold') b.api.beginHold();
    else void b.api.startRecording();
    if (cancel === 'blur') b.api.onWindowBlur();
    if (cancel === 'timeout') b.fire(30000);
    if (cancel === 'tap') b.api.toggleRecording();
    if (cancel === 'hold') b.api.endHold();
    if (cancel === 'switch') attach(b, 'B', '');
    if (cancel === 'dispose') b.api.unmountHotkey();
    assert.equal(b.state().startPending, false);
    const retry = b.api.startRecording();
    first.resolve({getTracks: () => [{stop() { stopped++; }}]});
    await flush();
    assert.equal(stopped, 1);
    assert.equal(b.state().startPending, true);
    second.resolve(b.stream);
    assert.equal(await retry, true);
    assert.equal(b.tracks[0].stops, 0);
    b.api.unmountHotkey();
    assert.equal(b.tracks[0].stops, 1);
  });
}

test('late permission cannot stop or detach the stream of a running retry', async () => {
  const late = deferred();
  let calls = 0, stopped = false;
  const b = browser({engine:'cloud-asr', getUserMedia: () => ++calls === 1 ? late.promise : Promise.resolve(b.stream)});
  const old = b.api.startRecording();
  b.api.onWindowBlur();
  await b.api.startRecording();
  late.resolve({getTracks: () => [{stop() { stopped = true; }}]});
  assert.equal(await old, false);
  assert.equal(stopped, true);
  assert.equal(b.state().recording, true);
  assert.equal(b.tracks[0].stops, 0);
  b.api.stopRecording();
  await flush();
  assert.equal(b.tracks[0].stops, 1);
});

test('Web Speech failure recovers the last hypothesis without copying the draft', () => {
  const b = browser();
  b.api.startWebSpeech();
  b.recognizers[0].result(['partial', false]);
  b.recognizers[0].onerror({error:'network'});
  b.recognizers[0].end();
  assert.equal(b.draft, 'draft');
  assert.deepEqual(recovered(b), ['partial']);
});
