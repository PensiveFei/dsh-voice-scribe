// SPDX-License-Identifier: MIT
const assert = require('node:assert/strict');
const { resolve } = require('node:path');

async function main() {
  const [modelDir, fixture, expected] = process.argv.slice(2);
  assert.ok(modelDir && fixture, 'Usage: npm run test:native -- <model-dir> <16-kHz-mono.wav> [expected text]');
  const { readWave } = require('sherpa-onnx-node');
  const { disposeRecognizer, TARGET_SAMPLE_RATE, transcribePcm } = await import('../lib/local-asr.js');
  const { samples, sampleRate } = readWave(resolve(fixture));
  assert.equal(sampleRate, TARGET_SAMPLE_RATE);
  assert.ok(samples instanceof Float32Array && samples.length > 0, 'The fixture must contain speech samples');
  try {
    const transcript = await transcribePcm(samples, sampleRate, resolve(modelDir));
    assert.ok(transcript.trim(), 'Native SenseVoice returned an empty transcript');
    if (expected) assert.ok(transcript.toLowerCase().includes(expected.toLowerCase()), 'Native transcript did not contain the expected text');
    console.log('Native SenseVoice smoke test passed on ' + process.platform + ' ' + process.arch);
  } finally {
    disposeRecognizer();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
