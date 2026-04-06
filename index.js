import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import express from 'express';
import qrcode from 'qrcode';
import pino from 'pino';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.SOS_API_KEY || 'cambia_esto';
const SESSION_ID = process.env.SESSION_ID || 'grupos';
const GROUP_SEND_TIMEOUT_MS = Number(process.env.GROUP_SEND_TIMEOUT_MS || 90000);
const GROUP_META_VALIDATE_TIMEOUT_MS = Number(process.env.GROUP_META_VALIDATE_TIMEOUT_MS || 5000);
const GROUP_SKIP_COMMUNITIES = String(process.env.GROUP_SKIP_COMMUNITIES || 'true').toLowerCase() !== 'false';
const GROUP_VALIDATE_METADATA = String(process.env.GROUP_VALIDATE_METADATA || 'true').toLowerCase() !== 'false';
const GROUP_REQUIRE_SELF_IN_CACHE = String(process.env.GROUP_REQUIRE_SELF_IN_CACHE || 'true').toLowerCase() !== 'false';
const GROUP_META_FALLBACK_ON_TIMEOUT = String(process.env.GROUP_META_FALLBACK_ON_TIMEOUT || 'true').toLowerCase() !== 'false';

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const state = {
  sock: null,
  listo: false,
  qr: null,
  numero: null,
  reconectando: false,
  retryCount: 0,
  close440Count: 0,
};

const authDir = path.join(__dirname, 'auth_info', SESSION_ID);
fs.mkdirSync(authDir, { recursive: true });

function auth(req, res, next) {
  const key = req.body?.api_key || req.query?.api_key || req.headers['x-api-key'];
  if (key !== API_KEY) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  next();
}

function ownKeys(numeroSesion, sock) {
  const keys = new Set();
  const ids = [numeroSesion, sock?.user?.id, sock?.user?.jid, sock?.user?.lid, sock?.user?.pn].filter(Boolean);
  for (const raw of ids) {
    const s = String(raw);
    const num = s.split('@')[0].replace(/\D/g, '');
    keys.add(s);
    if (num) {
      keys.add(num);
      keys.add(`${num}@s.whatsapp.net`);
      keys.add(`${num}@lid`);
    }
  }
  return keys;
}

function participantMatches(participant, keys) {
  const raw = String(participant?.id || participant?.jid || participant || '');
  if (!raw) return false;
  if (keys.has(raw)) return true;
  const num = raw.split('@')[0].replace(/\D/g, '');
  return !!num && keys.has(num);
}

function limpiarSenderKeys() {
  try {
    const files = fs.readdirSync(authDir).filter(f => f.startsWith('sender-key-'));
    for (const f of files) fs.unlinkSync(path.join(authDir, f));
    console.log(`[FIX] sender keys eliminadas: ${files.length}`);
    return files.length;
  } catch (e) {
    console.error('[FIX] Error limpiando sender keys:', e.message);
    return 0;
  }
}

async function obtenerGruposActivos(sock, numeroSesion) {
  const raw = await sock.groupFetchAllParticipating();
  const entries = Object.entries(raw || {});
  const keys = ownKeys(numeroSesion || sock?.user?.id, sock);
  const preliminares = [];
  const omitidos = [];

  for (const [gid, g] of entries) {
    const subject = String(g?.subject || '').trim();
    const participants = Array.isArray(g?.participants) ? g.participants : [];
    const hasSelfInCache = participants.some(p => participantMatches(p, keys));

    if (!gid.endsWith('@g.us')) {
      omitidos.push({ id: gid, nombre: subject || gid, razon: 'jid no es grupo' });
      continue;
    }
    if (!subject || subject.toLowerCase() === 'cargando...') {
      omitidos.push({ id: gid, nombre: subject || gid, razon: 'sin nombre válido' });
      continue;
    }
    if (GROUP_SKIP_COMMUNITIES && (g?.isCommunity || g?.isCommunityAnnounce)) {
      omitidos.push({ id: gid, nombre: subject, razon: g?.isCommunity ? 'community padre' : 'community announce' });
      continue;
    }
    if (!participants.length) {
      omitidos.push({ id: gid, nombre: subject, razon: 'sin participantes en cache' });
      continue;
    }
    if (GROUP_REQUIRE_SELF_IN_CACHE && !hasSelfInCache) {
      omitidos.push({ id: gid, nombre: subject, razon: 'la sesión no aparece en participantes cache' });
      continue;
    }

    preliminares.push({
      id: gid,
      nombre: subject,
      participantes: participants,
      descripcion: g?.desc || '',
      raw: g,
      hasSelfInCache,
    });
  }

  if (!GROUP_VALIDATE_METADATA) {
    return {
      groups: preliminares.map(g => ({ ...g.raw, id: g.id, subject: g.nombre, participants: g.participantes, desc: g.descripcion })),
      omitidos,
      rawCount: entries.length,
    };
  }

  const groups = [];
  for (const g of preliminares) {
    try {
      const meta = await Promise.race([
        sock.groupMetadata(g.id),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`metadata timeout ${GROUP_META_VALIDATE_TIMEOUT_MS}ms`)), GROUP_META_VALIDATE_TIMEOUT_MS)),
      ]);
      const participants = Array.isArray(meta?.participants) ? meta.participants : g.participantes;
      groups.push({
        ...g.raw,
        ...meta,
        id: g.id,
        subject: String(meta?.subject || g.nombre).trim(),
        participants,
        desc: meta?.desc || g.descripcion || '',
      });
    } catch (e) {
      const reason = String(e?.message || e);
      const isTimeout = /timeout/i.test(reason);
      if (isTimeout && GROUP_META_FALLBACK_ON_TIMEOUT && g.hasSelfInCache) {
        groups.push({
          ...g.raw,
          id: g.id,
          subject: g.nombre,
          participants: g.participantes,
          desc: g.descripcion || '',
          _metaFallback: true,
        });
      } else {
        omitidos.push({ id: g.id, nombre: g.nombre, razon: isTimeout ? 'metadata timeout sin fallback' : `metadata inválida: ${reason}` });
      }
    }
  }

  return { groups, omitidos, rawCount: entries.length };
}

async function conectarSesion() {
  const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: authState,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Chrome (Linux)', 'Chrome', '131.0.0.0'],
    syncFullHistory: false,
  });

  state.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      state.qr = await qrcode.toDataURL(qr);
      state.listo = false;
      console.log('[WA] QR generado');
    }

    if (connection === 'open') {
      state.listo = true;
      state.qr = null;
      state.reconectando = false;
      state.retryCount = 0;
      state.close440Count = 0;
      state.numero = sock.user?.id?.split(':')[0] || null;
      console.log(`[WA] Conectado: ${state.numero}`);
    }

    if (connection === 'close') {
      state.listo = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const reconectar = code !== DisconnectReason.loggedOut;
      console.log(`[WA] Desconectado. Código: ${code}`);

      if (code === 440) {
        state.close440Count += 1;
        const delay = Math.min(15000 * state.close440Count, 120000);
        console.log(`[WA] 440 stream replaced. Reintento en ${Math.round(delay / 1000)}s`);
        if (!state.reconectando) {
          state.reconectando = true;
          setTimeout(() => {
            state.reconectando = false;
            conectarSesion().catch(e => console.error('[WA] Error reconectando 440:', e.message));
          }, delay);
        }
        return;
      }

      if (!reconectar) {
        console.log('[WA] Logged out. Esperando reauth manual.');
        state.reconectando = false;
        return;
      }

      if (!state.reconectando) {
        state.reconectando = true;
        const delay = Math.min(5000 * (state.retryCount + 1), 30000);
        state.retryCount += 1;
        setTimeout(() => {
          state.reconectando = false;
          conectarSesion().catch(e => console.error('[WA] Error reconectando:', e.message));
        }, delay);
      }
    }
  });
}

function buildPayload({ mensaje, imagen_base64, video_base64 }) {
  if (video_base64) {
    const raw = video_base64.includes(',') ? video_base64.split(',')[1] : video_base64;
    const video = Buffer.from(raw, 'base64');
    return { video, mimetype: 'video/mp4', ...(mensaje ? { caption: mensaje } : {}) };
  }
  if (imagen_base64) {
    const raw = imagen_base64.includes(',') ? imagen_base64.split(',')[1] : imagen_base64;
    const image = Buffer.from(raw, 'base64');
    const isJpeg = image[0] === 0xFF && image[1] === 0xD8;
    return { image, mimetype: isJpeg ? 'image/jpeg' : 'image/png', ...(mensaje ? { caption: mensaje } : {}) };
  }
  return { text: mensaje || '' };
}

async function sendToGroup(gid, payload, groupName = gid) {
  await Promise.race([
    state.sock.sendMessage(gid, payload),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Timed Out')), GROUP_SEND_TIMEOUT_MS)),
  ]);
  console.log(`[SEND] OK -> ${groupName}`);
}

app.get('/', (req, res) => {
  res.send(`
  <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WA Grupos Publisher</title>
  <style>
  body{font-family:Arial,sans-serif;background:#0b0f19;color:#fff;padding:24px}
  .card{max-width:640px;margin:0 auto;background:#131a2a;border-radius:16px;padding:24px}
  .ok{color:#7CFC98}.bad{color:#ff9b9b}.muted{color:#9fb0d0}.btn{display:inline-block;padding:10px 14px;margin:6px 8px 0 0;background:#24314f;color:#fff;text-decoration:none;border-radius:10px}
  img{max-width:260px;border-radius:12px;background:#fff;padding:10px}
  code{background:#0b1323;padding:2px 6px;border-radius:6px}
  </style></head><body>
  <div class="card">
  <h1>WhatsApp Groups Publisher</h1>
  <p>Estado: <strong class="${state.listo ? 'ok' : 'bad'}">${state.listo ? 'Conectado' : 'No conectado'}</strong></p>
  <p class="muted">Número: ${state.numero || '—'}</p>
  <p class="muted">Sesión: ${SESSION_ID}</p>
  ${state.qr ? `<p>Escanea este QR:</p><img src="${state.qr}" alt="QR">` : '<p class="muted">Si no hay QR y no conecta, usa reauth.</p>'}
  <div>
    <a class="btn" href="/status">Status JSON</a>
    <a class="btn" href="/qr">QR JSON</a>
    <a class="btn" href="/grupos/lista?api_key=${encodeURIComponent(API_KEY)}">Listar grupos</a>
    <a class="btn" href="/sesion/limpiar-crypto?api_key=${encodeURIComponent(API_KEY)}">Limpiar crypto</a>
    <a class="btn" href="/sesion/reauth?api_key=${encodeURIComponent(API_KEY)}">Reauth</a>
  </div>
  </div></body></html>`);
});

app.get('/status', (req, res) => {
  res.json({
    ok: state.listo,
    session_id: SESSION_ID,
    numero: state.numero,
    tiene_qr: !!state.qr,
    timeout_ms: GROUP_SEND_TIMEOUT_MS,
  });
});

app.get('/qr', (req, res) => {
  res.json({ ok: true, tiene_qr: !!state.qr, qr: state.qr });
});

app.get('/grupos/lista', auth, async (req, res) => {
  if (!state.listo || !state.sock) return res.json({ ok: false, error: 'Sesión no conectada' });
  try {
    const { groups, omitidos, rawCount } = await obtenerGruposActivos(state.sock, state.numero);
    res.json({
      ok: true,
      total: groups.length,
      detectados: rawCount,
      omitidos: omitidos.length,
      grupos: groups.map(g => ({
        id: g.id,
        nombre: g.subject,
        participantes: g.participants?.length || 0,
        descripcion: g.desc || '',
      })),
      omitidos_detalle: omitidos,
    });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/grupos/enviar', auth, async (req, res) => {
  if (!state.listo || !state.sock) return res.json({ ok: false, error: 'Sesión no conectada' });

  const { grupo_ids, mensaje = '', imagen_base64, video_base64 } = req.body;
  if (!Array.isArray(grupo_ids) || !grupo_ids.length) {
    return res.json({ ok: false, error: 'Se espera array grupo_ids' });
  }
  if (!mensaje && !imagen_base64 && !video_base64) {
    return res.json({ ok: false, error: 'Manda mensaje o imagen_base64 o video_base64' });
  }

  const payload = buildPayload({ mensaje, imagen_base64, video_base64 });
  const resultados = [];
  let exitosos = 0;

  for (const gid of grupo_ids) {
    try {
      await sendToGroup(gid, payload, gid);
      resultados.push({ grupo: gid, ok: true });
      exitosos += 1;
      await new Promise(r => setTimeout(r, 2500));
    } catch (e) {
      resultados.push({ grupo: gid, ok: false, error: String(e?.message || e) });
    }
  }

  res.json({
    ok: true,
    total: grupo_ids.length,
    exitosos,
    fallidos: grupo_ids.length - exitosos,
    resultados,
  });
});

app.post('/test/grupos', auth, async (req, res) => {
  if (!state.listo || !state.sock) return res.json({ ok: false, error: 'Sesión no conectada' });
  try {
    const { groups } = await obtenerGruposActivos(state.sock, state.numero);
    const muestra = groups.slice(0, 3);
    const resultados = [];

    for (const g of muestra) {
      try {
        await sendToGroup(g.id, { text: '🧪 Test — WA Groups Publisher' }, g.subject || g.id);
        resultados.push({ grupo: g.subject || g.id, id: g.id, ok: true });
      } catch (e) {
        resultados.push({ grupo: g.subject || g.id, id: g.id, ok: false, error: String(e?.message || e) });
      }
    }

    res.json({ ok: true, total_probados: muestra.length, resultados });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.get('/sesion/limpiar-crypto', auth, async (req, res) => {
  const cleaned = limpiarSenderKeys();
  try {
    if (state.sock) {
      try { state.sock.end(); } catch {}
      state.sock = null;
    }
    state.listo = false;
    state.qr = null;
    state.reconectando = false;
    setTimeout(() => conectarSesion().catch(e => console.error('[WA] Error reconectando post-clean:', e.message)), 2500);
    res.json({ ok: true, cleaned, message: 'Sender keys limpiadas y reconexión iniciada' });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.get('/sesion/reauth', auth, async (req, res) => {
  try {
    if (state.sock) {
      try { state.sock.end(); } catch {}
      state.sock = null;
    }
    state.listo = false;
    state.qr = null;
    state.numero = null;
    state.reconectando = false;
    fs.rmSync(authDir, { recursive: true, force: true });
    fs.mkdirSync(authDir, { recursive: true });
    setTimeout(() => conectarSesion().catch(e => console.error('[WA] Error reauth:', e.message)), 2500);
    res.json({ ok: true, message: 'Auth borrada. Espera el nuevo QR.' });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`[SERVER] Puerto ${PORT}`);
  console.log(`[SERVER] Session ID: ${SESSION_ID}`);
});

conectarSesion().catch(e => {
  console.error('[BOOT] Error iniciando sesión:', e.message);
});
