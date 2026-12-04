const express = require('express');
const util = require('util');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const { exec } = require('child_process');

const execAsync = util.promisify(exec);
const app = express();
app.use(cors());
app.use(express.json());

const users = [];

const CLIPS_DIR = path.join(__dirname, 'clips');
const TEMP_DIR = path.join(__dirname, 'temp');
if (!fs.existsSync(CLIPS_DIR)) fs.mkdirSync(CLIPS_DIR, { recursive: true });
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

app.use('/clips', express.static(CLIPS_DIR));

app.post('/api/register', (req, res) => {
  const { email, password } = req.body;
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
  const { email, password } = req.body;
  const user = users.find((u) => u.email === email && u.password === password);
  if (!user) {
    return res.status(401).json({ message: 'Credenciales incorrectas.' });
  }
  return res.status(200).json({ message: 'Inicio de sesión exitoso.', ok: true });
});

async function analyzeAudioPeak(wavPath) {
  try {
    const { stderr } = await execAsync(
      `ffmpeg -i "${wavPath}" -af "volumedetect" -f null - 2>&1`
    );
    const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
    const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
    const maxDb = maxMatch ? parseFloat(maxMatch[1]) : -32;
    const meanDb = meanMatch ? parseFloat(meanMatch[1]) : -22;
    return { maxDb, meanDb };
  } catch (err) {
    return { maxDb: -27, meanDb: -23 };
  }
}

app.post('/api/scan-once', async (req, res) => {
  const { url, game } = req.body;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ viral: false, reason: 'Falta la URL del directo.' });
  }

  const stamp = Date.now();
  const rawFile = path.join(TEMP_DIR, `raw_${stamp}.mp4`);
  const wavFile = path.join(TEMP_DIR, `audio_${stamp}.wav`);
  const clipFile = path.join(CLIPS_DIR, `hd_${stamp}.mp4`);

  const cookiesPath = path.join(process.cwd(), 'cookies.txt');
  const cookieFlag = fs.existsSync(cookiesPath) ? ` --cookies "${cookiesPath}"` : '';
  const userAgent =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

  try {
    await execAsync(
      `yt-dlp${cookieFlag} --add-header "User-Agent:${userAgent}" --no-check-certificates --no-warnings -o "${rawFile}" "${url}"`
    );

    if (!fs.existsSync(rawFile)) {
      return res.json({ viral: false, reason: 'No se pudo descargar el segmento del directo.' });
    }

    const { maxDb, meanDb } = await analyzeAudioPeak(wavFile);
    const dynamicRange = Math.abs(maxDb - meanDb);

    if (maxDb < -18 && dynamicRange < 6) {
      if (fs.existsSync(rawFile)) fs.unlinkSync(rawFile);
      if (fs.existsSync(wavFile)) fs.unlinkSync(wavFile);
      return res.json({
        viral: false,
        reason: 'Tramo tranquilo en el directo. Esperando pico de emoción...'
      });
    }

    const safeLabel = (game || 'Directo').replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ\s]/g, '').trim() || 'Directo';
    const score = Math.min(99, Math.round(72 + Math.max(0, dynamicRange) * 2.1));
    const hook = `¡MOMENTO CLAVE EN VIVO! ${safeLabel} (${score}% viral)`;

    await execAsync(
      `ffmpeg -y -i "${rawFile}" -t 15 -vf "scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2" -c:v libx264 -preset ultrafast -crf 28 -c:a aac -b:a 128k "${clipFile}"`
    );

    if (fs.existsSync(rawFile)) fs.unlinkSync(rawFile);
    if (fs.existsSync(wavFile)) fs.unlinkSync(wavFile);

    return res.json({
      viral: true,
      clip: {
        id: `hd_${stamp}`,
        hook,
        score,
        videoUrl: `/clips/hd_${stamp}.mp4`,
        createdAt: stamp
      }
    });
  } catch (err) {
    if (fs.existsSync(rawFile)) fs.unlinkSync(rawFile);
    if (fs.existsSync(wavFile)) fs.unlinkSync(wavFile);
    return res.json({
      viral: false,
      reason: err.message || 'Error al analizar la transmisión.'
    });
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`Servidor HookDrop corriendo en puerto ${PORT}`);
});