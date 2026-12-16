import { readFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

const tasks = [
  'road_damage', 'flood', 'garbage', 'illegal_dumping', 'tree_damage',
  'crop_disease', 'water_leakage', 'electric_pole_damage', 'fire', 'building_damage',
];
const appUrl = process.env.EARTHMIND_URL || 'http://127.0.0.1:3010';
const ollamaUrl = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const model = process.env.OLLAMA_VISION_MODEL || 'qwen2.5vl:3b';

function normalize(label) {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

async function request(url, options = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000), ...options });
  const result = await response.json();
  if (!response.ok || result.success === false) {
    throw new Error(`HTTP ${response.status}: ${result.error?.message || result.message || 'Request failed'}`);
  }
  return result;
}

async function loadPhoto(folder, sample) {
  if (sample.file) {
    const imagePath = resolve(folder, sample.file);
    return { name: basename(imagePath), bytes: await readFile(imagePath) };
  }
  const name = sample.wikimediaFile.replaceAll(' ', '_');
  const hash = createHash('md5').update(name).digest('hex');
  const url = `https://upload.wikimedia.org/wikipedia/commons/${hash[0]}/${hash.slice(0, 2)}/${encodeURIComponent(name)}`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { 'User-Agent': 'EarthMind-Vision-Verification/1.0 (local prototype test)' },
  });
  if (!response.ok) throw new Error(`Photo download failed with HTTP ${response.status}`);
  return { name, bytes: Buffer.from(await response.arrayBuffer()) };
}

async function runCase(folder, sample) {
  const { name, bytes } = await loadPhoto(folder, sample);
  const { format } = await sharp(bytes).metadata();
  if (!['jpeg', 'png', 'webp'].includes(format)) throw new Error('Expected a JPEG, PNG, or WebP photo');
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: `image/${format}` }), name);
  const upload = await request(`${appUrl}/api/v1/evidence/upload`, { method: 'POST', body: form });
  const result = await request(`${appUrl}/api/v1/vision/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ evidenceId: upload.data.evidenceId, modelTask: 'auto' }),
  });
  const data = result.data;
  if (data.inferenceMode !== 'EXTERNAL_AI' || data.modelVersion !== model) {
    throw new Error(`Expected a live result from ${model}`);
  }
  const labels = data.boundingBoxes.map(box => box.label);
  const risk = data.riskAssessment.riskScore;
  if (!Number.isFinite(risk) || risk < 0 || risk > 100) throw new Error('Invalid risk score');
  const match = sample.expectedLabels.some(expected =>
    labels.some(label => ` ${normalize(label)} `.includes(` ${normalize(expected)} `)),
  );
  return { status: match ? 'MATCH' : labels.length ? 'REVIEW LABELS' : 'MISSED', labels, risk, evidenceId: upload.data.evidenceId };
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: node scripts/verify-live-vision.mjs <photo-manifest.json>');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  const cases = tasks.map(task => {
    const sample = manifest[task];
    if (sample && (typeof sample.file !== 'string' && typeof sample.wikimediaFile !== 'string' || !Array.isArray(sample.expectedLabels) ||
      !sample.expectedLabels.length || sample.expectedLabels.some(label => typeof label !== 'string' || !normalize(label)))) {
      throw new Error(`Invalid manifest entry for ${task}`);
    }
    return { task, sample };
  });
  let blocker;
  try {
    const installed = await request(`${ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!installed.models?.some(entry => entry.name === model)) throw new Error(`${model} is missing from Ollama`);
  } catch (error) {
    blocker = `Ollama unavailable at ${ollamaUrl}: ${error.cause?.code || error.message}`;
    console.error(blocker);
  }
  const rows = [];
  for (const { task, sample } of cases) {
    let result;
    if (!sample) result = { status: 'PHOTO REQUIRED' };
    else if (blocker) result = { status: 'MODEL UNAVAILABLE' };
    else {
      try {
        result = await runCase(dirname(resolve(file)), sample);
      } catch (error) {
        result = { status: 'ERROR', error: error.message };
      }
    }
    rows.push({ task, ...result });
    console.log(JSON.stringify(rows.at(-1)));
  }
  if (rows.some(row => row.status !== 'MATCH')) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
