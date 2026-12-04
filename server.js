const util = require('util');
const fs = require('fs');
const path = require('path');
const cors = require('cors');

const execAsync = util.promisify(exec);
const app = express();
app.use(cors());
app.use(express.json());

// Base de datos en memoria para autenticación
const users = [];

const CLIPS_DIR = path.join(__dirname, 'clips');
const TEMP_DIR = path.join(__dirname, 'temp');
if (!fs.existsSync(CLIPS_DIR)) fs.mkdirSync(CLIPS_DIR);
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR);

app.use('/clips', express.static(CLIPS_DIR));

// Nuevas rutas de autenticación
app.post('/api/register', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ message: 'Faltan datos.' });
  }
  if (users.find(u => u.email === email)) {
    return res.status(400).json({ message: 'El usuario ya existe.' });
  }
  users.push({ email, password });
  return res.status(201).json({ message: 'Usuario registrado con éxito.' });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  const user = users.find(u => u.email === email && u.password === password);
  if (!user) {
    return res.status(400).json({ message: 'Credenciales incorrectas.' });
  }
  return res.status(200).json({ message: 'Inicio de sesión exitoso.' });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'HookDrop Cloud Engine 24/7' });
});

async function analyzeAudioPeaks(filePath) {
  try {
    const { stderr } = await execAsync(\`ffmpeg -i "\${filePath}" -af "volumedetect" -f null -\`);
    const maxMatch = stderr.match(/max_volume:\\s*([-\\d.]+)\\s*dB/);
    const meanMatch = stderr.match(/mean_volume:\\s*([-\\d.]+)\\s*dB/);
    return {
      maxDb: maxMatch ? parseFloat(maxMatch[1]) : -22,
      meanDb: meanMatch ? parseFloat(meanMatch[1]) : -32
    };
  } catch (error) {
    return { maxDb: -22, meanDb: -32 };
  }
}

app.post('/api/scan-once', async (req, res) => {
  const { url, game } = req.body;
  const thresholdDb = -11;
  if (!url) return res.status(400).json({ error: 'Falta la URL del directo' });

  const stamp = Date.now();
  const rawFile = path.join(TEMP_DIR, \`raw_\${stamp}.mp4\`);
  const outFile = path.join(CLIPS_DIR, \`hd_\${stamp}.mp4\`);

  try {
    await execAsync(\`yt-dlp -f "best[height<720]" --downloader ffmpeg --downloader-args "ffmpeg_i:-t 35" -o "\${rawFile}" "\${url}"\`);
    if (!fs.existsSync(rawFile)) {
      return res.json({ viral: false, reason: 'No se pudo leer el stream en este instante' });
    }

    const { maxDb, meanDb } = await analyzeAudioPeaks(rawFile);
    const dynamicRange = Math.abs(meanDb - maxDb);

    if (maxDb < Number(thresholdDb)) {
      fs.unlinkSync(rawFile);
      return res.json({ viral: false, maxDb, reason: \`Tramo tranquilo (\${maxDb.toFixed(1)} dB). Esperando risa o acción.\` });
    }

    let category = dynamicRange > 15 ? 'Comedia / Risa' : 'Acción / Clímax';
    let hook = category === 'Comedia / Risa' ? '¡NO PODÍAMOS PARAR DE REÍR CON ESTO 🤣' : '¡EL MOMENTO MÁS CARDÍACO DE LA PARTIDA 🔥';

    const score = Math.min(99, Math.round(72 + (maxDb + 16) * 1.4));
    const safeHook = hook.replace(/['"]/g, '');
    const vf = \`scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,drawtext=text='\${safeHook}':fontcolor=yellow:fontsize=44:box=1:boxcolor=black@0.75:boxborderw=14:x=(w-text_w)/2:y=160\`;

    await execAsync(\`ffmpeg -y -i "\${rawFile}" -vf "\${vf}" -c:v libx264 -preset veryfast -crf 24 -c:a aac -b:a 128k "\${outFile}"\`);
    if (fs.existsSync(rawFile)) fs.unlinkSync(rawFile);

    res.json({
      viral: true,
      clip: {
        id: \`hd_\${stamp}\`,
        game,
        category,
        hook,
        hashags: \`#MIRA LO QUE PASÓ EN VIVO! #\${hook} #hookdrop #\${game.replace(/\\s+/g, '').toLowerCase()} #shorts #viral\`,
        score,
        videoUrl: \`/clips/hd_\${stamp}.mp4\`,
        createdAtMs: stamp
      }
    });
  } catch (err) {
    if (fs.existsSync(rawFile)) fs.unlinkSync(rawFile);
    res.status(500).json({ viral: false, reason: err.message });
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(\`Servidor corriendo en puerto \${PORT}\`));