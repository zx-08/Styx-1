// Relay server: it only ever sees ciphertext and hashes of invite codes.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, randomInt, createHash, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const CONSTELLATIONS = ('Andromeda,Antlia,Apus,Aquarius,Aquila,Ara,Aries,Auriga,Boötes,Caelum,' +
  'Camelopardalis,Cancer,Canes Venatici,Canis Major,Canis Minor,Capricornus,Carina,Cassiopeia,' +
  'Centaurus,Cepheus,Cetus,Chamaeleon,Circinus,Columba,Coma Berenices,Corona Australis,' +
  'Corona Borealis,Corvus,Crater,Crux,Cygnus,Delphinus,Dorado,Draco,Equuleus,Eridanus,Fornax,' +
  'Gemini,Grus,Hercules,Horologium,Hydra,Hydrus,Indus,Lacerta,Leo,Leo Minor,Lepus,Libra,Lupus,' +
  'Lynx,Lyra,Mensa,Microscopium,Monoceros,Musca,Norma,Octans,Ophiuchus,Orion,Pavo,Pegasus,' +
  'Perseus,Phoenix,Pictor,Pisces,Piscis Austrinus,Puppis,Pyxis,Reticulum,Sagitta,Sagittarius,' +
  'Scorpius,Sculptor,Scutum,Serpens,Sextans,Taurus,Telescopium,Triangulum,Triangulum Australe,' +
  'Tucana,Ursa Major,Ursa Minor,Vela,Virgo,Volans,Vulpecula').split(',');

const MAX_SPACES = 50, MAX_HISTORY = 200;
const MAX_BODY = 16 * 1024, MAX_MESSAGE = 1.5 * 1024 * 1024; // messages can carry a photo
const MAX_CHANNEL_BYTES = 20 * 1024 * 1024, MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const FILES = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/crypto.js': ['crypto.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/stars.js': ['stars.js', 'text/javascript'],
  '/qr.js': ['qr.js', 'text/javascript'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  // Optional: proves to Android that the APK belongs to this site.
  '/.well-known/assetlinks.json': ['assetlinks.json', 'application/json'],
};
const MAX_REACTION = 2048, MAX_REACTIONS = 1000, DAY = 24 * 60 * 60_000;
const MAX_FAILS = 5, LOCK = 15 * 60_000; // wrong admin passwords allowed per address, then a pause
const sha = s => createHash('sha256').update(s).digest('hex');
const token = () => randomBytes(24).toString('base64url');
const same = (a, b) => timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));

export function createServer({ adminPassword }) {
  const spaces = new Map(); // memory only, nothing is written to disk
  const failures = new Map(); // address -> { count, until }
  let totalBytes = 0;
  const size = m => m.iv.length + m.data.length;
  const line = data => JSON.stringify(data) + '\n';
  const canRead = (member, channel) => channel === 'chat' || member.access === 'all';
  const canPost = (member, channel) => channel === 'chat' || (channel === 'admin' && member.isAdmin);
  const wire = ({ expireAt, ...m }) => line({ ...m, ...(expireAt && { left: Math.max(0, expireAt - Date.now()) }) });
  const times = space => ({ now: Date.now(), createdAt: space.createdAt, expiresAt: space.expiresAt, vanish: space.vanish });

  // On Render the edge sets cf-connecting-ip itself. Elsewhere, headers could be faked, so use the socket.
  const address = req => (process.env.RENDER && req.headers['cf-connecting-ip']) || req.socket.remoteAddress;

  function broadcast(space, data, wanted = () => true) {
    for (const [stream, member] of space.streams) if (wanted(member)) stream.write(data);
  }

  const people = space => line({
    type: 'people',
    waiting: space.invites.size,
    people: [...space.members.values()].filter(m => !m.isAdmin).map(({ name, access }) => ({ name, access })),
  });
  const tellAdmin = space => broadcast(space, people(space), m => m.isAdmin);

  function drop(list) {
    const old = size(list.items.shift());
    list.bytes -= old;
    totalBytes -= old;
  }

  function sweep(space) {
    for (const channel of Object.values(space.channels)) {
      for (const list of Object.values(channel)) {
        while (list.items[0]?.expireAt <= Date.now()) drop(list);
      }
    }
  }

  function destroy(id) {
    const space = spaces.get(id);
    if (!space) return;
    clearTimeout(space.timer);
    clearInterval(space.sweeper);
    for (const channel of Object.values(space.channels)) {
      for (const list of Object.values(channel)) totalBytes -= list.bytes;
    }
    for (const res of space.streams.keys()) res.end(line({ type: 'closed' }));
    spaces.delete(id);
  }

  function schedule(id, space) {
    clearTimeout(space.timer);
    space.timer = setTimeout(() => destroy(id), space.expiresAt - Date.now());
  }

  const send = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  async function body(req, limit = MAX_BODY) {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > limit) throw new Error('too large');
    }
    return JSON.parse(raw);
  }

  function addMember(space, name, access, isAdmin = false) {
    const session = token();
    space.members.set(sha(session), { name, access, isAdmin });
    return { session, name, access, isAdmin };
  }

  async function openSpace(req, res) {
    const { password, id, minutes, vanish = 0 } = await body(req);
    const who = address(req), now = Date.now();
    for (const [key, f] of failures) if (f.until <= now) failures.delete(key);
    const record = failures.get(who) ?? { count: 0 };
    if (record.count >= MAX_FAILS) {
      return send(res, 429, { error: 'Too many wrong passwords. Try again in 15 minutes.' });
    }
    if (!same(String(password), adminPassword)) {
      failures.set(who, { count: record.count + 1, until: now + LOCK });
      return send(res, 403, { error: 'Wrong admin password' });
    }
    failures.delete(who);
    const valid = /^[\w-]{16,64}$/.test(id) && !spaces.has(id) &&
      Number.isFinite(minutes) && minutes > 0 && minutes <= 1440 &&
      Number.isFinite(vanish) && vanish >= 0 && vanish <= 60;
    if (!valid) return send(res, 400, { error: 'Invalid room settings' });
    if (spaces.size >= MAX_SPACES) return send(res, 503, { error: 'Server is full' });
    const list = () => ({ items: [], bytes: 0 });
    const space = {
      createdAt: now, expiresAt: now + minutes * 60_000, vanish: vanish * 60_000,
      invites: new Map(), issued: 0, members: new Map(), streams: new Map(), names: [...CONSTELLATIONS],
      channels: { admin: { message: list(), reaction: list() }, chat: { message: list(), reaction: list() } },
    };
    spaces.set(id, space);
    schedule(id, space);
    if (space.vanish) space.sweeper = setInterval(() => sweep(space), 1000);
    return send(res, 201, addMember(space, 'Admin', 'all', true));
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; media-src 'self' data:; frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && Object.hasOwn(FILES, path)) {
        const [file, type] = FILES[path];
        const data = await readFile(new URL(`./${file}`, import.meta.url));
        res.writeHead(200, { 'Content-Type': type.startsWith('image/') ? type : `${type}; charset=utf-8` });
        return res.end(data);
      }

      // Only someone with the admin password can open rooms.
      if (req.method === 'POST' && path === '/api/spaces') return await openSpace(req, res);

      const match = path.match(/^\/api\/spaces\/([\w-]+)\/(invites|join|messages|stream|typing|extend|remove|end)$/);
      if (!match) return send(res, 404, { error: 'Not found' });
      const [, id, action] = match;
      const space = spaces.get(id);
      if (!space || Date.now() >= space.expiresAt) {
        destroy(id);
        return send(res, 410, { error: 'This room does not exist or has expired' });
      }

      if (req.method === 'POST' && action === 'join') {
        const { invite } = await body(req);
        const hash = sha(String(invite));
        const access = space.invites.get(hash);
        // delete() succeeds once, so each link works for one person only
        if (!space.invites.delete(hash)) return send(res, 403, { error: 'This link is invalid or already used' });
        const [name] = space.names.splice(randomInt(space.names.length), 1);
        const joined = addMember(space, name, access);
        tellAdmin(space);
        return send(res, 200, joined);
      }

      const key = sha((req.headers.authorization ?? '').replace('Bearer ', ''));
      const member = space.members.get(key);
      if (!member) return send(res, 401, { error: 'Not a member of this room' });

      if (req.method === 'GET' && action === 'stream') {
        // Ask proxies not to buffer or compress the live stream.
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson',
          'Cache-Control': 'no-store, no-transform',
          'X-Accel-Buffering': 'no',
        });
        res.write(line({ type: 'hello', ...times(space) }));
        sweep(space);
        // All messages first, so every reaction finds its message.
        for (const kind of ['message', 'reaction']) {
          for (const [name, channel] of Object.entries(space.channels)) {
            if (canRead(member, name)) for (const m of channel[kind].items) res.write(wire(m));
          }
        }
        if (member.isAdmin) res.write(people(space));
        space.streams.set(res, member);
        const ping = setInterval(() => res.write(line({ type: 'ping' })), 25_000);
        res.on('close', () => { clearInterval(ping); space.streams.delete(res); });
        res.on('finish', () => clearInterval(ping));
        return;
      }

      if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
      const input = await body(req, action === 'messages' ? MAX_MESSAGE : MAX_BODY);
      // The room may have closed, or this person been removed, while the upload was arriving.
      if (spaces.get(id) !== space) return send(res, 410, { error: 'This room has closed' });
      if (!space.members.has(key)) return send(res, 401, { error: 'Not a member of this room' });

      if (action === 'messages') {
        const { channel, kind = 'message', iv, data } = input;
        if (!['admin', 'chat'].includes(channel) || !['message', 'reaction'].includes(kind) ||
          typeof iv !== 'string' || typeof data !== 'string') return send(res, 400, { error: 'Bad message' });
        if (!canPost(member, channel)) return send(res, 403, { error: 'Only the admin can post here' });
        const message = { type: kind, channel, from: member.name, iv, data };
        if (space.vanish) message.expireAt = Date.now() + space.vanish;
        if (kind === 'reaction' && size(message) > MAX_REACTION) return send(res, 400, { error: 'Bad reaction' });
        const list = space.channels[channel][kind];
        const max = kind === 'message' ? MAX_HISTORY : MAX_REACTIONS;
        // Oldest entries are dropped once a room reaches its limits.
        while (list.items.length && (list.items.length >= max || list.bytes + size(message) > MAX_CHANNEL_BYTES)) drop(list);
        if (totalBytes + size(message) > MAX_TOTAL_BYTES) return send(res, 503, { error: 'Server is full' });
        list.items.push(message);
        list.bytes += size(message);
        totalBytes += size(message);
        broadcast(space, wire(message), m => canRead(m, channel));
        return send(res, 201, { ok: true });
      }

      if (action === 'typing') {
        if (!canPost(member, input.channel)) return send(res, 403, { error: 'Only the admin can post here' });
        broadcast(space, line({ type: 'typing', channel: input.channel, from: member.name }),
          m => m !== member && canRead(m, input.channel));
        return send(res, 200, { ok: true });
      }

      // Everything below is for the admin only.
      if (!member.isAdmin) return send(res, 403, { error: 'Only the admin can do that' });

      if (action === 'invites') {
        const { hash, access } = input;
        if (!/^[0-9a-f]{64}$/.test(hash) || !['all', 'chat'].includes(access)) return send(res, 400, { error: 'Bad link' });
        if (space.issued >= CONSTELLATIONS.length) return send(res, 409, { error: 'No constellations left' });
        space.invites.set(hash, access);
        space.issued++;
        tellAdmin(space);
        return send(res, 201, { ok: true });
      }
      if (action === 'extend') {
        if (![15, 60].includes(input.minutes)) return send(res, 400, { error: 'Bad time' });
        space.expiresAt = Math.min(space.expiresAt + input.minutes * 60_000, Date.now() + DAY);
        schedule(id, space);
        broadcast(space, line({ type: 'time', ...times(space) }));
        return send(res, 200, { expiresAt: space.expiresAt });
      }
      if (action === 'remove') {
        const found = [...space.members].find(([, m]) => !m.isAdmin && m.name === input.name);
        if (!found) return send(res, 404, { error: 'That person is not here' });
        space.members.delete(found[0]); // the name is not reused, so nobody can pose as them
        for (const [stream, m] of space.streams) {
          if (m !== found[1]) continue;
          space.streams.delete(stream);
          stream.end(line({ type: 'removed' }));
        }
        tellAdmin(space);
        return send(res, 200, { ok: true });
      }
      send(res, 200, { ok: true }); // action === 'end'
      destroy(id);
    } catch {
      if (!res.headersSent) send(res, 400, { error: 'Bad request' });
    }
  });
  server.destroySpaces = () => [...spaces.keys()].forEach(destroy);
  server.on('close', server.destroySpaces);
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = process.env.PORT || 3000;
  const adminPassword = process.env.ADMIN_PASSWORD || token().slice(0, 16);
  if (adminPassword.length < 12) {
    console.error('ADMIN_PASSWORD must be at least 12 characters');
    process.exit(1);
  }
  createServer({ adminPassword }).listen(port, () => {
    console.log(`Open http://localhost:${port}`);
    if (!process.env.ADMIN_PASSWORD) console.log(`Admin password (this run only): ${adminPassword}`);
  });
}
