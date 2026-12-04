const express = require('express');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const app = express();
app.use(cors());
app.use(express.json());

// ───────────── Configuración ─────────────
const PORT = process.env.PORT || 10000;
const CAPTURE_SECONDS = Number(process.env.CAPTURE_SECONDS) || 30; // cuánto directo se graba en cada ciclo
const CLIP_SECONDS = Number(process.env.CLIP_SECONDS) || 15;       // duración del clip final
const MIN_JUMP_DB = Number(process.env.MIN_JUMP_DB) || 8;          // cuánto debe subir el audio sobre lo normal
const MIN_PEAK_DB = Number(process.env.MIN_PEAK_DB) || -35;        // volumen mínimo del pico
const ALLOWED_HOSTS = ['youtube.com', 'youtu.be', 'twitch.tv', 'kick.com', 'tiktok.com', 'facebook.com'];
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const CLIPS_DIR = path.join(__dirname, 'clips');
const TEMP_DIR = path.join(__dirname, 'temp');
fs.mkdirSync(CLIPS_DIR, { recursive: true });
fs.mkdirSync(TEMP_DIR, { recursive: true });
app.use('/clips', express.static(CLIPS_DIR));

// cookies.txt: puede estar junto al server o en "Secret Files" de Render (/etc/secrets).
// Se copia a una carpeta escribible porque yt-dlp intenta guardar las cookies al terminar.
let cookiesPath = null;
for (const p of [path.join(process.cwd(), 'cookies.txt'), '/etc/secrets/cookies.txt']) {
  if (fs.existsSync(p)) {
    cookiesPath = path.join(TEMP_DIR, 'cookies.txt');
    fs.copyFileSync(p, cookiesPath);
    break;
  }
}

app.get('/', (_req, res) => res.send('HookDrop OK'));

// ───────────── Usuarios (SIN CAMBIOS: pendiente de mejorar) ─────────────
// TODO: guardar en base de datos y cifrar contraseñas (hoy están en texto plano y se pierden al reiniciar).
const users = [];

app.post('/api/register', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ message: 'Faltan datos.' });
  }
  if (users.find((u) => u.email === email)) {
    return res.status(400).json({ message: 'El usuario ya existe.' });
  }
  users.push({ email, password });
  return res.status(200).json({ message: 'Usuario registrado con éxito.' });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = users.find((u) => u.email === email && u.password === password);
  if (!user) {
    return res.status(401).json({ message: 'Credenciales incorrectas.' });
  }
  return res.status(200).json({ message: 'Inicio de sesión exitoso.', ok: true });
});

// ───────────── Utilidades ─────────────
function safeUnlink(file) {
  try {
    if (file && fs.existsSync(file)) fs.unlinkSync(file);
  } catch (_) {}
}

// Solo aceptamos enlaces http(s) de plataformas conocidas.
function parseAllowedUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    return null;
  }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  const host = u.hostname.toLowerCase();
  const ok = ALLOWED_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  return ok ? u.toString() : null;
}

// 1) yt-dlp NO descarga: solo nos da la dirección directa del stream (-g).
async function getStreamUrls(url) {
  const args = [
    '--no-warnings',
    '--no-playlist',
    '--no-check-certificates',
    '--user-agent', USER_AGENT,
    '-f', 'best[height<=720]/best',
    '-g'
  ];
  if (cookiesPath) args.push('--cookies', cookiesPath);
  if (process.env.YTDLP_EXTRA_ARGS) {
    args.push(...process.env.YTDLP_EXTRA_ARGS.split(/\s+/).filter(Boolean));
  }
  args.push('--', url);

  const { stdout } = await execFileAsync('yt-dlp', args, { timeout: 60000, maxBuffer: 1024 * 1024 });
  const urls = stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!urls.length) throw new Error('NO_STREAM_URL');
  return urls.slice(0, 2); // a veces vienen video y audio por separado
}

// 2) ffmpeg graba SOLO N segundos del directo (así el proceso termina siempre).
async function captureSegment(streamUrls, rawFile) {
  const args = ['-y', '-loglevel', 'error'];
  for (const u of streamUrls) args.push('-i', u);
  if (streamUrls.length === 2) args.push('-map', '0:v:0', '-map', '1:a:0');
  args.push('-t', String(CAPTURE_SECONDS), '-c', 'copy', rawFile);
  await execFileAsync('ffmpeg', args, { timeout: (CAPTURE_SECONDS + 60) * 1000 });
}

// 3) Volumen (RMS en dB) de cada segundo de audio.
async function analyzeLoudness(file) {
  const filter =
    'aresample=44100,asetnsamples=n=44100:p=0,astats=metadata=1:reset=1,' +
    'ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-';
  const { stdout, stderr } = await execFileAsync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-af', filter, '-f', 'null', '-'],
    { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }
  );

  const points = [];
  let t = null;
  for (const line of `${stdout}\n${stderr}`.split('\n')) {
    const mt = line.match(/pts_time:([\d.]+)/);
    if (mt) {
      t = parseFloat(mt[1]);
      continue;
    }
    const mv = line.match(/RMS_level=(\S+)/);
    if (mv && t !== null) {
      const db = parseFloat(mv[1]);
      points.push({ t, db: Number.isFinite(db) ? db : -90 }); // "-inf" = silencio
      t = null;
    }
  }
  if (points.length > 3) points.pop(); // el último tramo suele estar incompleto
  return points;
}

function detectPeak(points) {
  if (points.length < 3) return null;
  const sorted = points.map((p) => p.db).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const peak = points.reduce((m, p) => (p.db > m.db ? p : m), points[0]);
  return { peak, median, jump: peak.db - median };
}

function friendlyError(err) {
  const msg = `${err.stderr || ''} ${err.message || ''}`;
  if (/sign in to confirm|not a bot/i.test(msg)) {
    return 'YouTube bloqueó al servidor (verificación anti-bot). Hace falta un cookies.txt válido.';
  }
  if (/javascript runtime|js.?runtime/i.test(msg)) {
    return 'yt-dlp necesita un runtime de JavaScript. Prueba YTDLP_EXTRA_ARGS="--js-runtimes node".';
  }
  if (/not currently live|will begin|premiere|offline/i.test(msg)) {
    return 'Ese enlace no tiene un directo activo en este momento.';
  }
  if (err.code === 'ENOENT') {
    return 'Falta yt-dlp o ffmpeg en el servidor.';
  }
  if (err.killed || err.code === 'ETIMEDOUT') {
    return 'Se agotó el tiempo al conectar con el directo.';
  }
  return 'No se pudo procesar el directo. Revisa los logs del servidor.';
}

// ───────────── Escaneo de un directo ─────────────
let scanning = false; // una sola captura a la vez (plan gratis de Render)

app.post('/api/scan-once', async (req, res) => {
  const { url, game } = req.body || {};
  const cleanUrl = typeof url === 'string' ? parseAllowedUrl(url.trim()) : null;
  if (!cleanUrl) {
    return res.status(400).json({
      viral: false,
      reason: 'Enlace no válido. Usa un enlace de YouTube, Twitch, Kick, TikTok o Facebook.'
    });
  }
  if (scanning) {
    return res.json({ viral: false, reason: 'Ya hay un análisis en curso. Espera unos segundos...' });
  }

  scanning = true;
  const stamp = Date.now();
  const rawFile = path.join(TEMP_DIR, `raw_${stamp}.mkv`);
  const clipFile = path.join(CLIPS_DIR, `hd_${stamp}.mp4`);

  try {
    const streamUrls = await getStreamUrls(cleanUrl);
    await captureSegment(streamUrls, rawFile);

    if (!fs.existsSync(rawFile)) {
      return res.json({ viral: false, reason: 'No se pudo grabar el segmento del directo.' });
    }

    const points = await analyzeLoudness(rawFile);
    const result = detectPeak(points);

    if (!result || result.jump < MIN_JUMP_DB || result.peak.db < MIN_PEAK_DB) {
      return res.json({
        viral: false,
        reason: 'Tramo tranquilo en el directo. Esperando pico de emoción...'
      });
    }

    const { peak, jump } = result;
    const start = Math.max(0, Math.min(peak.t - Math.floor(CLIP_SECONDS / 2), points.length - CLIP_SECONDS));

    await execFileAsync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-ss', String(start),
        '-i', rawFile,
        '-t', String(CLIP_SECONDS),
        '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart',
        clipFile
      ],
      { timeout: 120000 }
    );

    const safeLabel =
      String(game || 'Directo').replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ\s]/g, '').trim() || 'Directo';
    const score = Math.min(99, Math.round(65 + jump * 2));

    return res.json({
      viral: true,
      clip: {
        id: `hd_${stamp}`,
        hook: `¡MOMENTO CLAVE EN VIVO! ${safeLabel} (${score}% viral)`,
        score,
        videoUrl: `/clips/hd_${stamp}.mp4`,
        createdAt: stamp
      }
    });
  } catch (err) {
    console.error('[scan-once] error:', err.stderr || err.message);
    return res.json({ viral: false, reason: friendlyError(err) });
  } finally {
    scanning = false;
    safeUnlink(rawFile);
  }
});

// Borra clips con más de 1 hora para no llenar el disco.
setInterval(() => {
  const limit = Date.now() - 60 * 60 * 1000;
  for (const f of fs.readdirSync(CLIPS_DIR)) {
    const p = path.join(CLIPS_DIR, f);
    try {
      if (fs.statSync(p).mtimeMs < limit) fs.unlinkSync(p);
    } catch (_) {}
  }
}, 10 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Servidor HookDrop corriendo en puerto ${PORT}`);
});
