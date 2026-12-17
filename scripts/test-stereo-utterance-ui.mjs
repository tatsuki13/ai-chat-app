import test from 'node:test';
import assert from 'node:assert/strict';
import { tsLoader } from './test-helpers/load-ts.mjs';

// Run the panel's real handlers and lifecycle with deterministic React hooks and Blob URLs.
function fixture(enhancerFactory) {
  const hooks = [], pending = [], urls = new Map(), revoked = [];
  let cursor = 0, tree, next = 0, urlCount = 0;
  const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = blob => { const url = `blob:test-${++urlCount}`; urls.set(url, blob); return url; };
  URL.revokeObjectURL = url => { revoked.push(url); urls.delete(url); };
  const ref = { current: null };
  const react = {
    forwardRef: render => render,
    useMemo: factory => factory(),
    useState(initial) {
      const index = cursor++;
      if (!hooks[index]) hooks[index] = { value: initial };
      return [hooks[index].value, value => { hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value; }];
    },
    useRef(initial) { const index = cursor++; return hooks[index] ??= { current: initial }; },
    useEffect(effect, deps) {
      const index = cursor++, previous = hooks[index];
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        hooks[index] = { deps, cleanup: previous?.cleanup };
        pending.push(() => { hooks[index].cleanup?.(); hooks[index].cleanup = effect(); });
      }
    },
    useImperativeHandle(target, factory, deps) { react.useEffect(() => { target.current = factory(); return () => { target.current = null; }; }, deps); },
  };
  const actualEnhancement = tsLoader()('lib/client/stereo-mic/enhancement.ts');
  const load = tsLoader({ react, 'lib/client/stereo-mic/enhancement.ts': {
    ...actualEnhancement,
    createStereoEnhancement: enhancerFactory ?? (async options => {
      let disposed = false;
      return { push(frame) { if (!disposed) options.onFrame(frame); }, finish: async () => {}, dispose() { disposed = true; } };
    }),
  } });
  const { UtteranceDiagnostics } = load('app/stereo-mic-test/utterance-diagnostics.tsx');
  const info = { sampleRate: 8000 };
  function render() { cursor = 0; tree = UtteranceDiagnostics({ info }, ref); while (pending.length) pending.shift()(); return tree; }
  function walk(node) {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap(walk);
    return [node, ...walk(node.props?.children)];
  }
  function text(node) { return Array.isArray(node) ? node.map(text).join('') : typeof node === 'object' && node ? text(node.props?.children) : node ?? ''; }
  const button = name => walk(tree).find(node => node.type === 'button' && text(node) === name);
  async function click(name) { const target = button(name); assert.ok(target, name); assert.ok(!target.props.disabled, `${name} enabled`); const result = target.props.onClick(); render(); await result; render(); }
  async function push(left, right, milliseconds) {
    const length = Math.round(milliseconds * 8);
    ref.current.pushFrame({ left: new Float32Array(length).fill(left), right: new Float32Array(length).fill(right), firstFrame: next, sampleRate: 8000 });
    next += length; await new Promise(resolve => setImmediate(resolve)); render();
  }
  function change(labelText, value) {
    const label = walk(tree).find(node => node.type === 'label' && text(node).includes(labelText));
    assert.ok(label, labelText);
    const input = walk(label).find(node => (node.type === 'input' || node.type === 'select'));
    input.props.onChange({ target: { value, checked: value } }); render();
  }
  render();
  return { ref, render, push, click, change, button, urls, revoked, text: () => text(tree),
    items: () => walk(tree).filter(node => node.type === 'li'),
    close() { for (const hook of hooks) hook.cleanup?.(); URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; },
  };
}

test('panel automatically collects speaker WAVs, finalizes on disconnect, preserves labels, and cleans URLs', async () => {
  const f = fixture();
  try {
    await f.click('自動発話検出を開始');
    await f.push(.03, .008, 140);
    assert.match(f.text(), /L：発話中.*R：発話中/);
    await f.ref.current.stop('disconnect'); f.render();
    assert.equal(f.items().length, 2); assert.match(f.text(), /切断で確定/);
    assert.match(f.text(), /本人（L）/); assert.match(f.text(), /介護者（R）/);
    for (const blob of f.urls.values()) {
      const view = new DataView(await blob.arrayBuffer());
      assert.equal(view.getUint16(22, true), 1); assert.equal(view.getUint32(24, true), 16000);
    }
    await f.click('本人・介護者の左右を入れ替え');
    assert.match(f.text(), /本人（L）/); // Earlier recording retains its original role.
    await f.click('自動発話検出を開始'); assert.equal(f.urls.size, 0); assert.equal(f.revoked.length, 2);
    await f.push(.03, 0, 140); await f.click('検出を停止・残りを確定');
    assert.match(f.text(), /介護者（L）/);
    await f.push(.03, .03, 1000); assert.equal(f.urls.size, 1);
    await f.click('発話WAVをすべて破棄'); assert.equal(f.urls.size, 0);
  } finally { f.close(); }
});
test('explicit background calibration locks detection until completed or cancelled', async () => {
  const f = fixture();
  try {
    await f.click('環境音を2秒測定');
    assert.ok(f.button('自動発話検出を開始').props.disabled);
    await f.push(.001, .002, 2000);
    assert.ok(!f.button('自動発話検出を開始').props.disabled);
    assert.match(f.text(), /環境音：-60.0 dBFS/);
    await f.click('環境音を2秒測定'); await f.click('検出を停止・残りを確定');
    assert.ok(!f.button('自動発話検出を開始').props.disabled);
    await f.click('環境音の測定をリセット'); assert.match(f.text(), /環境音：未測定/);
  } finally { f.close(); }
});
test('bounded result list revokes evicted WAVs and unmount releases all remaining URLs', async () => {
  const f = fixture();
  try {
    await f.click('自動発話検出を開始');
    for (let i = 0; i < 35; i++) { await f.push(.03, 0, 140); await f.push(0, 0, 1600); }
    assert.equal(f.items().length, 30); assert.equal(f.urls.size, 30); assert.equal(f.revoked.length, 5);
    assert.match(f.text(), /累計 35 件/);
  } finally { f.close(); }
  assert.equal(f.urls.size, 0);
});


test('utterances sort by actual speech onset when pre-roll gives them the same recording start', async () => {
  const f = fixture();
  try {
    await f.click('自動発話検出を開始');
    await f.push(0, .03, 140); await f.push(0, 0, 60); await f.push(.03, 0, 140); await f.push(0, 0, 1800);
    const items = f.items();
    assert.equal(items.length, 2);
    assert.equal(items[0].props.children[0].props.children[0], '介護者');
    assert.equal(items[1].props.children[0].props.children[0], '本人');
  } finally { f.close(); }
});


test('panel checks local health, transcribes by speaker, and gain controls remain usable during capture', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(url);
    return Response.json(url.endsWith('/health') ? { ready: true, provider: 'local-whisper', model: 'small' } :
      { speaker: options.body.get('speaker'), transcript: '静かに話します。', provider: 'local-whisper', model: 'small' });
  };
  const f = fixture();
  try {
    f.change('自動で文字起こしする', true);
    assert.equal(f.button('自動発話検出を開始').props.disabled, true);
    await f.click('ローカルWhisperの起動確認'); f.render();
    assert.equal(f.button('自動発話検出を開始').props.disabled, false);
    await f.click('自動発話検出を開始'); await f.push(.03, 0, 140);
    f.change('L・本人の音量補正', 12); await f.push(0, 0, 1600);
    await new Promise(resolve => setImmediate(resolve)); f.render();
    assert.match(f.text(), /静かに話します。/);
    await f.push(.03, 0, 140); await f.push(0, 0, 1600);
    await new Promise(resolve => setImmediate(resolve)); f.render();
    const texts = f.items().map(item => JSON.stringify(item));
    assert.equal(texts.length, 2);
    assert.ok(texts[0].includes('音量補正 '));
    assert.match(f.text(), /音量補正 0 dB/); assert.match(f.text(), /音量補正 \+12 dB/);
    assert.equal(calls.filter(url => url === '/api/transcribe-utterance').length, 2);
  } finally { f.close(); globalThis.fetch = originalFetch; }
});
test('full transcription queue stops detection after the PCM callback without duplicating final audio', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => url.endsWith('/health') ? Response.json({ ready: true, provider: 'local-whisper', model: 'small' }) : new Promise(() => {});
  const f = fixture();
  try {
    f.change('自動で文字起こしする', true);
    await f.click('ローカルWhisperの起動確認'); f.render(); await f.click('自動発話検出を開始');
    for (let i = 0; i < 9; i++) { await f.push(.03, 0, 140); await f.push(0, 0, 1600); }
    await new Promise(resolve => setImmediate(resolve)); f.render();
    assert.equal(f.items().length, 9);
    assert.match(f.text(), /待ち上限に達したため発話検出を停止/);
    assert.match(f.text(), /処理待ち：8 件/);
    assert.equal(f.button('検出を停止・残りを確定').props.disabled, true);
  } finally { f.close(); globalThis.fetch = originalFetch; }
});


test('visible result placeholder and one start button enable local transcription without hidden checkbox steps', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => Response.json(url.endsWith('/health')
    ? { ready: true, provider: 'local-whisper', model: 'small' }
    : { speaker: options.body.get('speaker'), transcript: 'ここに文章が表示されます。', provider: 'local-whisper', model: 'small' });
  const f = fixture();
  try {
    assert.match(f.text(), /まだ文字起こし結果はありません/);
    await f.click('文字起こしを開始'); f.render();
    assert.match(f.text(), /文字起こし中：話し終えた後に文章が表示されます/);
    await f.push(.03, 0, 140); await f.push(0, 0, 1600);
    await new Promise(resolve => setImmediate(resolve)); f.render();
    assert.match(f.text(), /ここに文章が表示されます。/);
    assert.doesNotMatch(f.text(), /まだ文字起こし結果はありません/);
  } finally { f.close(); globalThis.fetch = originalFetch; }
});
test('one-button start shows health failure and cannot start after disconnection during preparation', async () => {
  const originalFetch = globalThis.fetch;
  let respond;
  globalThis.fetch = async () => new Promise(resolve => { respond = resolve; });
  const f = fixture();
  try {
    const pending = f.click('文字起こしを開始');
    await f.ref.current.stop('disconnect');
    respond(Response.json({ ready: true, provider: 'local-whisper', model: 'small' }));
    await pending; f.render();
    assert.match(f.text(), /文字起こしは停止中/);
    globalThis.fetch = async () => Response.json({ error: 'ローカル認識サービスを起動してください。' }, { status: 503 });
    await f.click('文字起こしを開始'); f.render();
    assert.match(f.text(), /認識サービス：ローカル認識サービスを起動してください/);
    assert.match(f.text(), /文字起こしは停止中/);
  } finally { f.close(); globalThis.fetch = originalFetch; }
});


test('same WAV can be recognized with the alternate profile while preserving the earlier text for comparison', async () => {
  const originalFetch = globalThis.fetch;
  const files = [], profiles = [];
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/health')) return Response.json({ ready: true, provider: 'local-whisper', model: 'small' });
    profiles.push(options.body.get('recognitionProfile')); files.push(options.body.get('audio'));
    return Response.json({ speaker: 'elder', transcript: files.length === 1 ? '元の認識です。' : '比較用の認識です。', provider: 'local-whisper', model: 'small' });
  };
  const f = fixture();
  try {
    await f.click('文字起こしを開始'); f.render();
    await f.push(.03, 0, 300); await f.push(0, 0, 1600);
    await new Promise(resolve => setImmediate(resolve)); f.render();
    await f.click('検出を停止・残りを確定');
    f.change('認識方法', 'stereo-context');
    await f.click('この音声を選択中の設定で再認識');
    await new Promise(resolve => setImmediate(resolve)); f.render();
    assert.deepEqual(profiles, ['default', 'stereo-context']);
    assert.deepEqual(await files[0].arrayBuffer(), await files[1].arrayBuffer());
    assert.match(f.text(), /比較前（標準（スマホと同じ））：元の認識です。/);
    assert.match(f.text(), /比較用の認識です。/);
    assert.equal(f.urls.size, 1);
  } finally { f.close(); globalThis.fetch = originalFetch; }
});
test('long-turn technical segments render one combined paragraph while each WAV remains available', async () => {
  const originalFetch = globalThis.fetch;
  let part = 0;
  globalThis.fetch = async (url, options) => Response.json(url.endsWith('/health') ? { ready: true, provider: 'local-whisper', model: 'small' } :
    { speaker: options.body.get('speaker'), transcript: ++part === 1 ? '前半です。' : '後半です。', provider: 'local-whisper', model: 'small' });
  const f = fixture();
  try {
    await f.click('文字起こしを開始'); f.render();
    await f.push(.03, 0, 31000); await f.push(0, 0, 1600);
    await new Promise(resolve => setImmediate(resolve)); f.render();
    assert.equal(f.items().length, 2); assert.equal(f.urls.size, 2);
    assert.match(f.text(), /前半です。後半です。/);
  } finally { f.close(); globalThis.fetch = originalFetch; }
});


test('manual error retry preserves the failed utterance recognition profile', async () => {
  const originalFetch = globalThis.fetch;
  const profiles = [];
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/health')) return Response.json({ ready: true, provider: 'local-whisper', model: 'small' });
    profiles.push(options.body.get('recognitionProfile'));
    if (profiles.length === 1) return Response.json({ error: 'invalid test audio' }, { status: 400 });
    return Response.json({ speaker: 'elder', transcript: '再試行の結果です。', provider: 'local-whisper', model: 'small' });
  };
  const f = fixture();
  try {
    await f.click('文字起こしを開始'); f.render();
    await f.push(.03, 0, 300); await f.push(0, 0, 1600);
    await new Promise(resolve => setImmediate(resolve)); f.render();
    await f.click('この発話を再試行');
    await new Promise(resolve => setImmediate(resolve)); f.render();
    assert.deepEqual(profiles, ['default', 'default']);
    assert.match(f.text(), /再試行の結果です。/);
  } finally { f.close(); globalThis.fetch = originalFetch; }
});


test('stop drains enhanced tail, keeps same-interval original audio, and compares recognition using either WAV', async () => {
  const originalFetch = globalThis.fetch, files = [];
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/health')) return Response.json({ ready: true, provider: 'local-whisper', model: 'small' });
    files.push(options.body.get('audio'));
    return Response.json({ speaker: 'elder', transcript: files.length === 1 ? '補正した音声です。' : '元の音声です。', provider: 'local-whisper', model: 'small' });
  };
  let disposed = false, finishes = 0;
  const f = fixture(async options => {
    const frames = [];
    return {
      push(frame) { frames.push({ ...frame, left: frame.left.map(x => x * 3), right: frame.right.map(x => x * 3), rawLeft: frame.left.slice(), rawRight: frame.right.slice() }); },
      async finish() { finishes++; for (const frame of frames) options.onFrame(frame); frames.length = 0; },
      dispose() { disposed = true; },
    };
  });
  try {
    await f.click('文字起こしを開始'); await f.push(.03, 0, 300);
    assert.equal(f.items().length, 0);
    await f.ref.current.stop('disconnect'); await new Promise(resolve => setImmediate(resolve)); f.render();
    assert.equal(finishes, 1); assert.equal(disposed, true); assert.equal(f.items().length, 1); assert.equal(f.urls.size, 2);
    assert.match(f.text(), /切断で確定/); assert.match(f.text(), /原音（補正前・比較用）/); assert.match(f.text(), /補正した音声です。/);
    await f.click('同じ区間の原音で再認識'); await new Promise(resolve => setImmediate(resolve)); f.render();
    assert.equal(files.length, 2); assert.equal(files[0].size, files[1].size);
    const enhanced = new DataView(await files[0].arrayBuffer()), raw = new DataView(await files[1].arrayBuffer());
    assert.ok(enhanced.getInt16(44, true) > raw.getInt16(44, true) * 2.9);
    assert.match(f.text(), /元の音声です。/); assert.match(f.text(), /比較前.*補正した音声です。.*音声：補正後/);
    await f.click('発話WAVをすべて破棄'); assert.equal(f.urls.size, 0);
  } finally { f.close(); globalThis.fetch = originalFetch; }
});
test('cancelled enhancement startup cannot activate a late worker or collect audio', async () => {
  let resolve, disposed = false;
  const f = fixture(async () => new Promise(done => { resolve = done; }));
  try {
    const starting = f.click('自動発話検出を開始');
    await f.click('検出を停止・残りを確定');
    resolve({ push: assert.fail, finish: async () => {}, dispose() { disposed = true; } });
    await starting; f.render();
    assert.equal(disposed, true); assert.match(f.text(), /自動検出は停止中/);
    await f.push(.1, .1, 300); assert.equal(f.items().length, 0);
  } finally { f.close(); }
});
test('enhancement startup failure is visible and never silently records unprocessed audio', async () => {
  const f = fixture(async () => { throw new Error('補正モデルを読み込めません'); });
  try {
    await f.click('自動発話検出を開始');
    assert.match(f.text(), /補正モデルを読み込めません/); assert.match(f.text(), /自動検出は停止中/);
    await f.push(.1, .1, 300); assert.equal(f.items().length, 0);
  } finally { f.close(); }
});

test('the weaker microphone boost cap can be adjusted independently before starting', async () => {
  let selected;
  const f = fixture(async options => {
    selected = options.settings;
    return { push(frame) { options.onFrame(frame); }, finish: async () => {}, dispose() {} };
  });
  try {
    f.change('R・介護者の自動増幅上限', 6);
    await f.click('自動発話検出を開始');
    assert.equal(selected.maxGainDbByChannel.left, 18); assert.equal(selected.maxGainDbByChannel.right, 6);
    await f.click('検出を停止・残りを確定');
  } finally { f.close(); }
});
