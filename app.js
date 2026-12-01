import { encrypt, decrypt, randomId, sha256Hex } from './crypto.js';
import { sigil } from './stars.js';
import { qrSvg } from './qr.js';

const $ = id => document.getElementById(id);
const CHANNELS = ['admin', 'chat'];
const EMOJI = ['👍', '❤️', '😂', '😮', '😢', '✨'];
const AUDIO = /^data:audio\/(webm|mp4|ogg)[;,]/;

let state = null, tab = 'chat', countdown = null, clock = null;
let replyTo = null, recording = null, lastTyping = 0, linkCount = 0;
let seen = new Set();
const messages = new Map(); // id -> what is on screen
const typers = new Map(); // "channel name" -> timeout
const drafts = { admin: '', chat: '' };

// Creates an element. Text is always added as text, never as HTML.
function h(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
const show = id => ['create', 'join', 'chat', 'closed'].forEach(s => { $(s).hidden = s !== id; });
const fail = text => { $('error').textContent = text; $('panelError').textContent = text; };
$('error').onclick = () => fail('');

const save = () => sessionStorage.setItem('chat', JSON.stringify(state)); // survives a reload of this tab
function saved() {
  try { return JSON.parse(sessionStorage.getItem('chat')); } catch { return null; }
}

async function api(path, payload, session) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(session && { Authorization: `Bearer ${session}` }) },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
const act = (action, payload) => api(`/api/spaces/${state.space}/${action}`, payload, state.session);

// ---------- entering ----------

$('createForm').onsubmit = async e => {
  e.preventDefault();
  fail('');
  try {
    const space = randomId(), keys = { chat: randomId(32), admin: randomId(32) };
    const me = await api('/api/spaces', {
      password: $('password').value, id: space,
      minutes: Number($('minutes').value), vanish: Number($('vanish').value),
    });
    $('password').value = '';
    state = { space, keys, ...me };
    save();
    enter();
  } catch (err) { fail(err.message); }
};

$('joinForm').onsubmit = async e => {
  e.preventDefault();
  fail('');
  try {
    const { space, keys, invite } = state;
    const me = await api(`/api/spaces/${space}/join`, { invite });
    state = { space, keys, ...me };
    save();
    enter();
  } catch (err) { fail(err.message); }
};

function enter() {
  show('chat');
  $('mySigil').replaceChildren(sigil(state.name));
  $('me').textContent = state.isAdmin ? 'You are the Admin' : `You are ${state.name}`;
  $('manage').hidden = !state.isAdmin;
  $('tab-admin').hidden = state.access !== 'all';
  select(state.access === 'all' ? 'admin' : 'chat');
  connect();
}

// ---------- admin panel ----------

$('manage').onclick = () => { fail(''); $('panel').showModal(); };
$('panelClose').onclick = () => $('panel').close();

$('inviteForm').onsubmit = async e => {
  e.preventDefault();
  fail('');
  try {
    const { space, keys } = state;
    const access = $('access').value, invite = randomId();
    await act('invites', { hash: await sha256Hex(invite), access });
    // Everything after # stays in the browser. Chat-only links do not carry the admin room key.
    const link = `${location.origin}/#${space}.${invite}.${keys.chat}.${access === 'all' ? keys.admin : ''}`;
    addLink(link, access);
  } catch (err) { fail(err.message); }
};

function addLink(link, access) {
  const input = h('input', { value: link, readOnly: true, onfocus: () => input.select() });
  input.setAttribute('aria-label', 'One-time link');
  const code = h('div', { className: 'code' }, qrSvg(link), h('p', {}, 'One person only. Let them scan this, or send the link.'));
  const copy = h('button', { type: 'button', textContent: 'Copy link' });
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(link); copy.textContent = 'Link copied'; } catch { input.select(); }
  };
  const toggle = h('button', { type: 'button', className: 'quiet', textContent: 'Hide QR' });
  toggle.onclick = () => {
    code.hidden = !code.hidden;
    toggle.textContent = code.hidden ? 'Show QR' : 'Hide QR';
  };
  const buttons = h('div', { className: 'row' }, copy);
  if (navigator.share) {
    buttons.append(h('button', { type: 'button', textContent: 'Share', onclick: () => navigator.share({ url: link }).catch(() => {}) }));
  }
  buttons.append(toggle);
  // Only the newest QR stays open, so the wrong one is not scanned by mistake.
  for (const li of $('links').children) {
    li.querySelector('.code').hidden = true;
    li.querySelector('.quiet').textContent = 'Show QR';
  }
  const title = h('strong', {}, `Link ${++linkCount}: ${access === 'all' ? 'both rooms' : 'chat room only'}`);
  $('links').prepend(h('li', {}, title, code, input, buttons));
}

function showPeople({ people, waiting }) {
  $('count').textContent = `${people.length} joined, ${waiting} ${waiting === 1 ? 'link' : 'links'} unused`;
  $('manage').textContent = `Manage (${people.length})`;
  $('people').replaceChildren(...people.map(({ name, access }) => {
    const remove = h('button', { type: 'button', className: 'danger', textContent: 'Remove' });
    remove.onclick = async () => {
      if (!confirm(`Remove ${name}? They will not be able to come back with the same link.`)) return;
      try { await act('remove', { name }); } catch (err) { fail(err.message); }
    };
    return h('li', {}, sigil(name), h('span', {}, name, h('small', {}, access === 'all' ? 'both rooms' : 'chat only')), remove);
  }));
}

for (const [id, minutes] of [['add15', 15], ['add60', 60]]) {
  $(id).onclick = () => act('extend', { minutes }).then(() => fail(''), err => fail(err.message));
}
$('end').onclick = async () => {
  if (!confirm('Close both rooms for everyone now? This cannot be undone.')) return;
  try { await act('end', {}); } catch (err) { fail(err.message); }
};

// ---------- sending ----------

// The room is captured by the caller, so switching tabs mid-send cannot redirect a message.
async function post(channel, content, kind = 'message') {
  const { space, keys, name } = state;
  const sealed = await encrypt(keys[channel], space, channel, name, content);
  await act('messages', { channel, kind, ...sealed });
}

const takeReply = channel => (replyTo?.channel === channel ? replyTo.id : undefined);
function setReply(target) {
  replyTo = target;
  $('replying').hidden = !target;
  $('replyText').textContent = target ? `Replying to ${target.from}: ${target.preview}` : '';
}
$('replyCancel').onclick = () => setReply(null);

$('sendForm').onsubmit = async e => {
  e.preventDefault();
  const channel = tab, text = $('text').value.trim(), reply = takeReply(channel);
  if (!text) return;
  $('text').value = '';
  try {
    await post(channel, { text, reply });
    if (reply && replyTo?.id === reply) setReply(null);
    lastTyping = 0;
    fail('');
  } catch (err) {
    if (tab === channel && !$('text').value) $('text').value = text;
    fail(err.message);
  }
};

$('text').oninput = () => {
  if (!$('text').value || Date.now() - lastTyping < 2500) return;
  lastTyping = Date.now();
  act('typing', { channel: tab }).catch(() => {});
};

// Redrawing on a canvas shrinks the photo and strips metadata such as GPS location.
async function shrink(file) {
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('Could not read that image'); });
  for (let max = 1600; max >= 400; max *= 0.75) {
    const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', 0.8);
    if (url.length <= 900_000) return url;
  }
  throw new Error('That image is too large');
}

$('photo').onchange = async e => {
  const channel = tab, file = e.target.files[0], reply = takeReply(channel);
  e.target.value = '';
  if (!file) return;
  try {
    fail('Sending photo…');
    await post(channel, { image: await shrink(file), reply });
    if (reply) setReply(null);
    fail('');
  } catch (err) { fail(err.message); }
};

// ---------- voice notes ----------

const asDataUrl = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = reject;
  reader.readAsDataURL(blob);
});

$('mic').onclick = async () => {
  if (recording) return;
  const current = recording = { channel: tab, reply: takeReply(tab), chunks: [], keep: false };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (recording !== current) return stream.getTracks().forEach(t => t.stop()); // room closed meanwhile
    // MP4 plays on the most phones; WebM is the fallback.
    const mimeType = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm'].find(t => MediaRecorder.isTypeSupported(t));
    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 24_000 });
    current.recorder = recorder;
    recorder.ondataavailable = e => current.chunks.push(e.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      clearInterval(current.timer);
      $('recording').hidden = true;
      if (recording === current) recording = null;
      if (!current.keep || !state) return;
      try {
        const audio = await asDataUrl(new Blob(current.chunks, { type: recorder.mimeType.split(';')[0] }));
        if (audio.length > 1_050_000) throw new Error('That voice note is too long. Try a shorter one.');
        await post(current.channel, { audio, reply: current.reply });
        if (current.reply) setReply(null);
        fail('');
      } catch (err) { fail(err.message); }
    };
    recorder.start();
    const started = Date.now();
    const tick = () => {
      const s = Math.floor((Date.now() - started) / 1000);
      $('recTime').textContent = `Recording for ${current.channel === 'admin' ? 'Admin room' : 'Chat room'}, 0:${String(Math.min(s, 59)).padStart(2, '0')}`;
      if (s >= 60) stopRecording(true);
    };
    current.timer = setInterval(tick, 250);
    tick();
    $('recording').hidden = false;
  } catch {
    if (recording === current) recording = null;
    fail('Could not use the microphone. Allow microphone access and try again.');
  }
};

function stopRecording(keep) {
  if (!recording) return;
  if (!recording.recorder) { recording = null; return; }
  recording.keep = keep;
  if (recording.recorder.state !== 'inactive') recording.recorder.stop();
}
$('recSend').onclick = () => stopRecording(true);
$('recCancel').onclick = () => stopRecording(false);

// ---------- showing messages ----------

// Builds text and link nodes without innerHTML, so messages cannot inject markup.
function linkify(text) {
  return text.split(/(https?:\/\/[^\s<>"]+)/g).flatMap((part, i) => {
    if (i % 2 === 0) return [part];
    const url = part.replace(/[.,!?;:)\]]+$/, '');
    return [h('a', { href: url, textContent: url, target: '_blank', rel: 'noopener noreferrer' }), part.slice(url.length)];
  });
}

$('viewer').onclick = () => $('viewer').close();
function view(src) {
  $('viewerImage').src = src;
  $('viewer').showModal();
}

const canPost = channel => channel === 'chat' || state.isAdmin;
const nearBottom = log => log.scrollHeight - log.scrollTop - log.clientHeight < 120;
const toBottom = log => { log.scrollTop = log.scrollHeight; };

function addMessage(channel, from, payload, left) {
  const { id, at, text, image, audio, reply } = payload;
  const log = $(`log-${channel}`), stick = nearBottom(log) || from === state.name;
  const bubble = h('div', { className: 'bubble' });
  let preview;

  if (typeof reply === 'string') {
    const original = messages.get(reply);
    const quote = h('div', { className: 'quote' },
      original?.channel === channel ? `${original.from}: ${original.preview}` : 'Original message is gone');
    quote.dataset.quote = reply;
    bubble.append(quote);
  }
  if (typeof image === 'string' && image.startsWith('data:image/jpeg;base64,')) {
    preview = 'Photo';
    const img = h('img', { alt: `Photo from ${from}`, src: image });
    img.onload = () => { if (stick) toBottom(log); };
    const open = h('button', { type: 'button', className: 'picture', onclick: () => view(image) }, img);
    open.setAttribute('aria-label', 'View photo full screen');
    bubble.append(open);
  } else if (typeof audio === 'string' && AUDIO.test(audio)) {
    preview = 'Voice note';
    bubble.append(h('audio', { controls: true, src: audio }));
  } else {
    preview = String(text ?? '').slice(0, 80);
    bubble.append(h('div', { className: 'words' }, ...linkify(String(text ?? ''))));
  }

  const head = h('div', { className: 'head' },
    h('strong', {}, from),
    h('time', {}, new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
  const chips = h('div', { className: 'chips' });
  const body = h('div', { className: 'body' }, head, bubble, chips);
  const li = h('li', {}, sigil(from), body);
  if (from === state.name) li.classList.add('mine');
  if (from === 'Admin') li.classList.add('from-admin');

  const entry = { id, channel, from, preview, li, chips, reactions: new Map() };
  if (canPost(channel)) {
    const more = h('button', { type: 'button', className: 'more', textContent: '⋯', onclick: () => openActions(entry, body) });
    more.setAttribute('aria-label', `Reply or react to ${from}`);
    head.append(more);
  }
  if (left !== undefined) entry.timer = setTimeout(() => vanish(id), left);
  messages.set(id, entry);
  log.append(li);
  if (stick) toBottom(log);
}

function openActions(entry, body) {
  const open = body.querySelector('.actions');
  document.querySelectorAll('.actions').forEach(a => a.remove());
  if (open) return;
  const bar = h('div', { className: 'actions' }, ...EMOJI.map(emoji => h('button', {
    type: 'button', textContent: emoji, onclick: () => { bar.remove(); react(entry, emoji); },
  })));
  bar.append(h('button', {
    type: 'button', className: 'reply', textContent: 'Reply',
    onclick: () => { bar.remove(); setReply(entry); $('text').focus(); },
  }));
  body.append(bar);
  bar.scrollIntoView({ block: 'nearest' });
}

function react(entry, emoji) {
  const on = !entry.reactions.get(emoji)?.has(state.name);
  post(entry.channel, { react: entry.id, emoji, on }, 'reaction').catch(err => fail(err.message));
}

function addReaction(channel, from, { react: target, emoji, on }) {
  const entry = messages.get(target);
  // A reaction only counts in the room it was sent to.
  if (!entry || entry.channel !== channel || !EMOJI.includes(emoji)) return;
  const names = entry.reactions.get(emoji) ?? new Set();
  if (on) names.add(from); else names.delete(from);
  entry.reactions.set(emoji, names);
  entry.chips.replaceChildren(...[...entry.reactions].filter(([, n]) => n.size).map(([e, n]) => {
    const chip = h('button', { type: 'button', textContent: `${e} ${n.size}`, title: [...n].join(', ') });
    chip.setAttribute('aria-pressed', n.has(state.name));
    chip.disabled = !canPost(channel);
    chip.onclick = () => react(entry, e);
    return chip;
  }));
}

function vanish(id) {
  const entry = messages.get(id);
  if (!entry) return;
  // If this photo is open full screen, close it too.
  if (entry.li.querySelector('img')?.src === $('viewerImage').src) {
    $('viewer').close();
    $('viewerImage').removeAttribute('src');
  }
  entry.li.remove();
  messages.delete(id);
  if (replyTo?.id === id) setReply(null);
  for (const quote of document.querySelectorAll('.quote')) {
    if (quote.dataset.quote === id) quote.textContent = 'Original message is gone';
  }
}

// ---------- typing ----------

function showTyping() {
  const names = [...typers.keys()].filter(k => k.startsWith(`${tab} `)).map(k => k.slice(tab.length + 1));
  $('typing').textContent = !names.length ? ''
    : names.length === 1 ? `${names[0]} is typing…`
    : names.length === 2 ? `${names[0]} and ${names[1]} are typing…`
    : 'Several constellations are typing…';
}
function setTyping(channel, from, on) {
  const key = `${channel} ${from}`;
  clearTimeout(typers.get(key));
  if (on) typers.set(key, setTimeout(() => setTyping(channel, from, false), 4000));
  else typers.delete(key);
  showTyping();
}

// ---------- rooms and live connection ----------

function select(channel) {
  drafts[tab] = $('text').value;
  tab = channel;
  $('text').value = drafts[tab];
  for (const c of CHANNELS) {
    $(`tab-${c}`).setAttribute('aria-pressed', c === tab);
    $(`log-${c}`).hidden = c !== tab;
  }
  $(`tab-${tab}`).classList.remove('unread');
  setReply(null);
  $('composer').hidden = !canPost(tab);
  $('readonly').hidden = canPost(tab);
  $('text').placeholder = tab === 'admin' ? 'Announce to your constellations' : 'Message';
  showTyping();
  toBottom($(`log-${tab}`));
}
$('tab-admin').onclick = () => select('admin');
$('tab-chat').onclick = () => select('chat');

function clearMessages() {
  for (const entry of messages.values()) clearTimeout(entry.timer);
  messages.clear();
  seen = new Set();
  for (const c of CHANNELS) $(`log-${c}`).replaceChildren();
  $('viewer').close();
  $('viewerImage').removeAttribute('src');
}

async function connect() {
  const abort = new AbortController();
  let watchdog;
  const alive = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => abort.abort(), 60_000); // the server pings every 25 s
  };
  try {
    alive();
    const res = await fetch(`/api/spaces/${state.space}/stream`, {
      headers: { Authorization: `Bearer ${state.session}` }, signal: abort.signal,
    });
    if (res.status === 401) return close('You were removed', 'The Admin removed you from these rooms.');
    if (res.status === 410) return close();
    if (!res.ok) throw new Error('retry');
    clearMessages();
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      alive();
      const lines = (buffer + value).split('\n');
      buffer = lines.pop();
      for (const item of lines) await handle(JSON.parse(item), Date.now());
    }
  } catch { /* network drop: retry below */ }
  clearTimeout(watchdog);
  if (state?.session) setTimeout(connect, 2000);
}

async function handle(msg, received) {
  if (!state) return;
  if (msg.type === 'closed') return close();
  if (msg.type === 'removed') return close('You were removed', 'The Admin removed you from these rooms.');
  if (msg.type === 'hello' || msg.type === 'time') return startCountdown(msg);
  if (msg.type === 'people') return showPeople(msg);
  const { type, channel, from } = msg;
  if (!CHANNELS.includes(channel)) return;
  if (type === 'typing') return setTyping(channel, from, true);
  if (type !== 'message' && type !== 'reaction') return;
  let payload;
  try {
    payload = await decrypt(state.keys[channel], state.space, channel, from, msg);
  } catch {
    if (type === 'message') $(`log-${channel}`).append(h('li', { className: 'notice' }, 'A message could not be verified.'));
    return;
  }
  if (!state || seen.has(payload.id)) return; // ignore replays
  seen.add(payload.id);
  if (type === 'reaction') return addReaction(channel, from, payload);
  const left = msg.left === undefined ? undefined : msg.left - (Date.now() - received);
  if (left <= 0) return;
  setTyping(channel, from, false);
  addMessage(channel, from, payload, left);
  if (channel !== tab) $(`tab-${channel}`).classList.add('unread');
}

function startCountdown({ now, createdAt, expiresAt, vanish: after }) {
  clock = now - Date.now(); // trust the server's clock, not the phone's
  $('vanishNote').textContent = after ? `Messages vanish after ${Math.round(after / 60_000 * 10) / 10} min` : '';
  clearInterval(countdown);
  const tick = () => {
    const left = Math.max(0, expiresAt - Date.now() - clock);
    const s = Math.ceil(left / 1000), hours = Math.floor(s / 3600), min = Math.floor((s % 3600) / 60);
    $('timer').textContent = `Closes in ${hours ? `${hours}h ${min}m` : `${min}m ${s % 60}s`}`;
    $('river').style.width = `${Math.min(100, (left / (expiresAt - createdAt)) * 100)}%`;
  };
  tick();
  countdown = setInterval(tick, 1000);
}

function close(title = 'The rooms are closed', text = 'Nothing was kept.') {
  stopRecording(false);
  state = null;
  clearInterval(countdown);
  sessionStorage.removeItem('chat');
  clearMessages();
  for (const key of [...typers.keys()]) { clearTimeout(typers.get(key)); typers.delete(key); }
  $('links').replaceChildren();
  $('people').replaceChildren();
  $('panel').close();
  setReply(null);
  $('text').value = drafts.admin = drafts.chat = '';
  fail('');
  $('closedTitle').textContent = title;
  $('closedText').textContent = text;
  show('closed');
}

function init() {
  const [space, invite, chat, admin] = location.hash.slice(1).split('.');
  history.replaceState(null, '', '/'); // hide the secrets from the address bar
  const previous = saved();
  if (chat && previous?.isAdmin) {
    fail('You are the admin in this tab. Open the invite link in a new tab instead.');
  } else if (chat) {
    state = { space, invite, keys: { chat, admin } };
    return show('join');
  }
  state = previous;
  state ? enter() : show('create');
}
addEventListener('hashchange', () => location.reload());
// Some free hosts sleep without incoming requests, which would erase the rooms.
setInterval(() => { if (state?.session) fetch('/').catch(() => {}); }, 4 * 60_000);
init();
