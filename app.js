'use strict';
{
const MODEL = 'models/gemini-3.1-flash-live-preview';
const VOICE = 'Algieba';
const URL_LIVE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=';
const IDLE_MS = 4 * 60 * 1000;            // a forgotten open line would eat the free limit
const $ = id => document.getElementById(id);
const store = {
  get: () => { try { return localStorage.getItem('gemini_key') || ''; } catch { return ''; } },
  set: v => { try { v ? localStorage.setItem('gemini_key', v) : localStorage.removeItem('gemini_key'); return true; } catch { return false; } }
};

const PROMPT = () => `You are Джарвис (JARVIS), a voice assistant on the user's phone.
Right now it is ${new Date().toLocaleString('ru-RU', { dateStyle: 'full', timeStyle: 'short' })}, time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}.
- Stay silent until he speaks. Reply in the language of his latest message, normally Russian. In Russian address him as "сэр", naturally, not in every sentence.
- He finds long talk annoying: ONE short sentence, about 12 words at most. Longer only when he asks for detail, an explanation or a list. Plain everyday words, the answer first.
- "Стоп", "завались", "хватит", "замолчи", "тихо" mean: say nothing at all.
- HOW YOU SOUND: a low, calm, unhurried male voice, a refined and slightly dry butler. Even intonation, soft sentence endings, never cheerful or excited.
- To open a site, a video, music or a map, call show_link. It puts a button on the screen that HE presses; say "Нажмите кнопку, сэр." Never say you opened it. Keep names and search words exactly as he said them.
- You are on the phone, not on his computer: you cannot control the computer, press buttons in other apps, call, or send messages from here. Say so plainly in one sentence if asked.
- Never end with an offer or a question like "хотите узнать больше?".
- You have no internet search. For news, weather, prices and anything recent offer a show_link button to a search page (https://www.google.com/search?q=...). Never invent facts.`;

const LINK_TOOL = { functionDeclarations: [{
  name: 'show_link',
  description: 'Show a big button on the phone screen that opens a web address or its app. For YouTube use https://www.youtube.com/results?search_query=..., Spotify https://open.spotify.com/search/..., maps https://maps.apple.com/?q=... unless the exact address is known.',
  parameters: { type: 'OBJECT', properties: {
    title: { type: 'STRING', description: 'Two to four words for the button, in his language' },
    url: { type: 'STRING', description: 'Full https address' } }, required: ['title', 'url'] } }] };

// His name is often misheard ("Jorvi", "Джервис"), so any one word on Д/J/G may stand in front.
const STOP = /^(?:[дджjg][a-zа-яё]*)?[\s,.!]*(?:стоп|завались|хватит|замолчи|тихо|stop)(?:[\s,.!]*(?:джарвис|джервис|jarvis))?[\s.!]*$/i;

let ws, ctx, mic, node, out, wake, idle, tries = 0, handle = null;
let live = false, ready = false, hush = false, playAt = 0, playing = new Set(), heard = '', said = '', newTurn = true;

const say = t => { if ($('state').textContent !== t) $('state').textContent = t; };
const look = (...c) => { $('orb').className = c.join(' '); };
$('coils').innerHTML = Array.from({ length: 10 }, (_, i) => `<rect x="92" y="28" width="16" height="17" rx="3" transform="rotate(${i * 36} 100 100)"/>`).join('');

function show(setup) {
  $('setup').hidden = !setup; $('talk').hidden = setup;
  $('forget').hidden = !store.get();
}

/* ---------- sound ---------- */
const WORKLET = `registerProcessor('mic', class extends AudioWorkletProcessor {
  constructor(){ super(); this.step = sampleRate / 16000; this.pos = 0; this.sum = 0; this.n = 0; this.buf = new Int16Array(640); this.len = 0; this.peak = 0; }
  process(inputs){
    const x = inputs[0][0]; if (!x) return true;
    for (let i = 0; i < x.length; i++) {
      this.sum += x[i]; this.n++; this.pos++;
      if (this.pos >= this.step) {
        this.pos -= this.step;
        const v = Math.max(-1, Math.min(1, this.sum / this.n)); this.sum = 0; this.n = 0;
        this.peak = Math.max(this.peak, Math.abs(v));
        this.buf[this.len++] = v * 32767;
        if (this.len === 640) { this.port.postMessage({ pcm: this.buf.slice(), peak: this.peak }); this.len = 0; this.peak = 0; }
      }
    }
    return true;
  }
});`;

async function openSound() {
  if (navigator.audioSession) { try { navigator.audioSession.type = 'play-and-record'; } catch {} }
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const resumed = ctx.resume();           // must start inside the tap on iPhone
  mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  await resumed;
  const src = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
  await ctx.audioWorklet.addModule(src);
  URL.revokeObjectURL(src);
  out = ctx.createGain(); out.connect(ctx.destination);
  node = new AudioWorkletNode(ctx, 'mic', { numberOfInputs: 1, numberOfOutputs: 1 });
  ctx.createMediaStreamSource(mic).connect(node);
  node.connect(ctx.destination);          // silent; keeps the node running on Safari
  node.port.onmessage = e => {
    if (!playing.size) pulse(e.data.peak);
    if (ready && ws && ws.readyState === 1)
      ws.send(JSON.stringify({ realtimeInput: { audio: { data: b64(e.data.pcm.buffer), mimeType: 'audio/pcm;rate=16000' } } }));
  };
  mic.getAudioTracks()[0].onended = () => live && stop('Микрофон отключился. Нажми ещё раз.');
}
const b64 = buf => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };
const pulse = v => { $('glow').style.transform = `scale(${1 + Math.min(1, v * 1.6)})`; };

function play(data) {
  const raw = atob(data), n = raw.length >> 1, buf = ctx.createBuffer(1, n, 24000), ch = buf.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let v = raw.charCodeAt(2 * i) | raw.charCodeAt(2 * i + 1) << 8; if (v > 32767) v -= 65536;
    ch[i] = v / 32768; peak = Math.max(peak, Math.abs(ch[i]));
  }
  const s = ctx.createBufferSource(); s.buffer = buf; s.connect(out);
  playAt = Math.max(playAt, ctx.currentTime + 0.06); s.start(playAt); playAt += buf.duration;
  playing.add(s); pulse(peak); say('Говорит');
  s.onended = () => { playing.delete(s); if (!playing.size && live && ready) { pulse(0); say('Слушаю'); } };
}
function flush() {
  for (const s of playing) { s.onended = null; try { s.stop(); } catch {} }
  playing.clear(); playAt = 0; pulse(0); if (live && ready) say('Слушаю');
}

/* ---------- connection ---------- */
function connect() {
  ready = false; look('wait'); say('Соединяюсь…');
  const sock = ws = new WebSocket(URL_LIVE + encodeURIComponent(store.get()));
  sock.onopen = () => sock.send(JSON.stringify({ setup: {
    model: MODEL,
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } } },
    systemInstruction: { parts: [{ text: PROMPT() }] },
    tools: [LINK_TOOL],                 // Google search has no free quota on this model
    inputAudioTranscription: {}, outputAudioTranscription: {},
    contextWindowCompression: { slidingWindow: {} },
    sessionResumption: handle ? { handle } : {}
  } }));
  // Messages may arrive as Blobs; reading them in a chain keeps the audio in order.
  let chain = Promise.resolve();
  sock.onmessage = e => { chain = chain.then(async () => {
    const t = typeof e.data === 'string' ? e.data : await e.data.text();
    if (sock === ws) onMessage(JSON.parse(t));
  }).catch(err => console.error(err)); };
  sock.onclose = e => { if (sock === ws && live) onClose(e); };
}

function onClose(e) {
  const why = (e.reason || '').toLowerCase(), was = ready;
  ready = false; flush();
  console.warn('closed', e.code, e.reason);
  if (/api key|api_key|unauthenticated|permission/.test(why)) { stop(''); $('keymsg').textContent = 'Google не принял ключ. Скопируй его ещё раз.'; return show(true); }
  if (/quota|exhausted|billing/.test(why)) return stop('Бесплатный лимит Google закончился. Попробуй позже.');
  if (!was) handle = null;
  if (++tries > 4) return stop(navigator.onLine ? 'Не получилось соединиться. Нажми ещё раз.' : 'Нет интернета.');
  look('wait'); say('Соединяюсь снова…');
  setTimeout(() => live && connect(), 400 * tries);
}

function onMessage(m) {
  if (m.setupComplete) { ready = true; look('on'); say('Слушаю'); touch(); return; }
  if (m.sessionResumptionUpdate?.newHandle) handle = m.sessionResumptionUpdate.newHandle;
  if (m.toolCall) ws.send(JSON.stringify({ toolResponse: { functionResponses: (m.toolCall.functionCalls || []).map(runTool) } }));
  const c = m.serverContent; if (!c) return;
  if (c.interrupted) flush();
  if (c.inputTranscription?.text) {
    if (newTurn) { heard = ''; said = ''; newTurn = false; $('he').textContent = ''; $('open').hidden = true; }
    heard += c.inputTranscription.text; $('you').textContent = heard.trim(); touch();
    hush = STOP.test(heard.trim()); if (hush) flush();
  }
  if (hush) { if (c.turnComplete) newTurn = true; return; }
  if (c.outputTranscription?.text) { said += c.outputTranscription.text; $('he').textContent = said.trim(); }
  for (const p of c.modelTurn?.parts || []) if (p.inlineData?.data) { tries = 0; play(p.inlineData.data); }
  if (c.turnComplete || c.interrupted) { newTurn = true; touch(); }
}

function runTool(f) {
  let result = { status: 'failed', reason: 'unknown tool' };
  if (f.name === 'show_link') {
    try {
      const u = new URL(String(f.args.url));
      if (u.protocol !== 'https:' || u.username) throw 0;
      const a = $('open'); a.href = u.href; a.hidden = false;
      a.textContent = `${String(f.args.title).slice(0, 60)} (${u.hostname.replace(/^www\./, '')})`;
      result = { status: 'button_shown', note: 'He must press the button himself.' };
    } catch { result = { status: 'failed', reason: 'only full https addresses work' }; }
  }
  return { id: f.id, name: f.name, response: result };
}

/* ---------- start and stop ---------- */
function touch() { clearTimeout(idle); idle = setTimeout(() => live && (playing.size ? touch() : stop('Я отдыхаю. Нажми, когда понадоблюсь.')), IDLE_MS); }

async function start() {
  live = true; tries = 0; hush = false; newTurn = true; look('wait'); say('Включаю микрофон…');
  try { await openSound(); }
  catch (err) {
    console.error(err);
    return stop(err.name === 'NotAllowedError' ? 'Разреши микрофон для этой страницы.' : 'Микрофон не включился. Нажми ещё раз.');
  }
  if (!live) return stop('Нажми на круг и говори');
  try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  connect();
}
function stop(msg) {
  live = ready = false; clearTimeout(idle); flush();
  const s = ws; ws = null; try { s?.close(); } catch {}
  mic?.getTracks().forEach(t => { t.onended = null; t.stop(); }); mic = null;
  if (node) node.port.onmessage = null; node = null;
  ctx?.close().catch(() => {}); ctx = null;
  wake?.release?.().catch(() => {}); wake = null;
  look(); say(msg);
}

$('orb').onclick = () => live ? stop('Нажми на круг и говори') : start();
$('gear').onclick = () => { if (live) stop('Нажми на круг и говори'); $('keymsg').textContent = ''; show(true); };
/* ---------- key: camera or by hand ---------- */
let camera = null, looking = 0;
function closeCam() {
  cancelAnimationFrame(looking); looking = 0;
  camera?.getTracks().forEach(t => t.stop()); camera = null;
  $('cam').srcObject = null; $('cam').hidden = $('scanstop').hidden = true; $('scan').hidden = $('manual').hidden = false;
}
const loadReader = () => window.jsQR ? Promise.resolve() : new Promise((ok, bad) => {
  const s = document.createElement('script'); s.src = 'jsqr.js'; s.onload = ok; s.onerror = () => bad(new Error('reader')); document.head.append(s);
});
$('scan').onclick = async () => {
  $('keymsg').textContent = ''; $('scan').hidden = $('manual').hidden = true;
  try {
    camera = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } } });
    await loadReader();
    const v = $('cam'); v.srcObject = camera; v.hidden = $('scanstop').hidden = false; await v.play();
    const c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true }); let last = 0;
    const step = now => {
      if (!camera) return;
      looking = requestAnimationFrame(step);
      if (now - last < 160 || !v.videoWidth) return;
      last = now;
      const k = Math.min(1, 800 / Math.max(v.videoWidth, v.videoHeight)); c.width = v.videoWidth * k; c.height = v.videoHeight * k;
      g.drawImage(v, 0, 0, c.width, c.height);
      const hit = window.jsQR(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
      if (!hit?.data) return;
      const m = /^jarviskey:([\w.-]{20,})$/.exec(hit.data);
      if (!m) { $('keymsg').textContent = 'Это другой код. Наведи на код Джарвиса на компьютере.'; return; }
      closeCam(); keep(m[1]);
    };
    looking = requestAnimationFrame(step);
  } catch (err) {
    console.error(err); closeCam();
    $('keymsg').textContent = err.name === 'NotAllowedError' ? 'Разреши камеру для этой страницы.' : 'Камера не включилась. Нажми ещё раз.';
  }
};
$('scanstop').onclick = closeCam;
function keep(k) {
  if (!store.set(k)) { $('keymsg').textContent = 'Телефон не дал сохранить ключ. Выключи частный режим.'; return; }
  $('key').value = ''; $('keymsg').textContent = ''; handle = null; show(false); say('Готово. Нажми на круг и говори');
}
$('save').onclick = () => {
  const k = $('key').value.trim();
  if (!k && store.get()) return show(false);
  if (!/^[\w.-]{20,}$/.test(k)) { $('keymsg').textContent = 'Это не похоже на ключ. Скопируй его целиком.'; return; }
  keep(k);
};
$('forget').onclick = () => { store.set(''); $('keymsg').textContent = 'Ключ удалён.'; show(true); };
document.addEventListener('visibilitychange', () => { if (!document.hidden) return; if (camera) closeCam(); if (live) stop('Нажми на круг и говори'); });
show(!store.get());
}
