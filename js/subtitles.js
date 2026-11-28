import { SUBTITLES_API_BASE_URL } from './config.js';

const api = SUBTITLES_API_BASE_URL.replace(/\/$/, '');
const maxBytes = 2 * 1024 * 1024;

function timestamp(value) {
  const match = /^(?:(\d+):)?([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(value);
  if (!match) return NaN;
  return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
}

export function parseSubtitles(text) {
  const cues = [];
  for (const block of text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)) {
    const lines = block.trim().split('\n');
    if (/^(?:NOTE(?:\s|$)|STYLE$|REGION$|WEBVTT(?:\s|$))/.test(lines[0])) continue;
    const index = lines[0].includes('-->') ? 0 : 1;
    const timing = /^(\S+)\s+-->\s+(\S+)/.exec(lines[index]?.trim() || '');
    if (!timing) continue;
    const start = timestamp(timing[1]);
    const end = timestamp(timing[2]);
    const caption = lines.slice(index + 1).join('\n').replace(/<[^>]*>/g, '').trim();
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && caption) cues.push({ start, end, caption });
  }
  return cues.sort((a, b) => a.start - b.start);
}

export function subtitleQuery(target, language) {
  const params = new URLSearchParams({ languages: language, order_by: 'download_count', order_direction: 'desc', type: target.media_type === 'tv' ? 'episode' : 'movie' });
  if (target.media_type === 'tv') {
    params.set('parent_tmdb_id', target.id);
    params.set('season_number', target.season);
    params.set('episode_number', target.episode);
  } else params.set('tmdb_id', target.id);
  return params;
}

async function fetchSubtitleResource(url, endpoint, signal, options) {
  const timeout = AbortSignal.timeout(12000);
  try {
    return await fetch(url, {
      ...options, credentials: 'omit', signal: AbortSignal.any([signal, timeout]),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    if (timeout.aborted) throw new Error(`${endpoint}: se agotó el tiempo de espera.`);
    throw new Error(`${endpoint}: el navegador bloqueó la solicitud o falló la conexión (posible CORS).`);
  }
}

async function workerRequest(path, signal, body) {
  const endpoint = `${api}/subtitles/${path}`;
  const response = await fetchSubtitleResource(endpoint, 'Servicio de subtítulos', signal, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${data?.error || 'No se pudo obtener el subtítulo.'}`);
  if (!data || typeof data !== 'object') throw new Error('Respuesta de subtítulos inesperada.');
  return data;
}

export async function searchSubtitles(target, language, token, signal) {
  if (!['es', 'ea'].includes(language)) {
    throw new Error('La búsqueda externa está disponible en español y español latino. Para otros idiomas, usa las pistas del reproductor o carga un archivo.');
  }
  const params = new URLSearchParams({ type: target.media_type, tmdbId: target.id });
  if (target.media_type === 'tv') {
    params.set('season', target.season);
    params.set('episode', target.episode);
  }
  const payload = await workerRequest(`search?${params}`, signal);
  if (!Array.isArray(payload.tracks)) throw new Error('El servicio devolvió un catálogo inesperado.');
  return payload.tracks.filter(track => typeof track?.token === 'string' && typeof track.label === 'string')
    .filter(track => language !== 'ea' || ['ea', 'es-419'].includes(track.language))
    .map(track => ({ id: track.token, name: [track.label, track.release].filter(Boolean).join(' · ') }));
}

export async function subtitleDownload(id, token, signal) {
  const payload = await workerRequest('prepare', signal, { token: id });
  const url = URL.parse(payload.url);
  if (!url || url.origin !== new URL(api).origin || url.protocol !== 'https:' ||
      url.pathname !== '/subtitles/track.vtt' || url.username || url.password) {
    throw new Error('El servicio devolvió un enlace de subtítulos inesperado.');
  }
  return { url: url.href };
}

export async function fetchSubtitleFile(url, signal) {
  const parsed = URL.parse(url);
  if (!parsed || parsed.origin !== new URL(api).origin || parsed.pathname !== '/subtitles/track.vtt') {
    throw new Error('El archivo de subtítulos debe provenir del servicio configurado.');
  }
  const response = await fetchSubtitleResource(url, 'Archivo de subtítulos', signal, { referrerPolicy: 'no-referrer' });
  if (!response.ok) throw new Error(`HTTP ${response.status}: no se pudo obtener el archivo de subtítulos.`);
  return readSubtitleFile(await response.blob());
}

export async function readSubtitleFile(file) {
  if (file.size > maxBytes) throw new Error('El archivo de subtítulos supera 2 MB.');
  const bytes = await file.arrayBuffer();
  let text;
  const [first, second] = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 2));
  if (first === 0xff && second === 0xfe) text = new TextDecoder('utf-16le').decode(bytes);
  else if (first === 0xfe && second === 0xff) text = new TextDecoder('utf-16be').decode(bytes);
  else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { text = new TextDecoder('windows-1252').decode(bytes); }
  }
  const cues = parseSubtitles(text);
  if (!cues.length) throw new Error('El archivo no contiene subtítulos SRT o WebVTT válidos.');
  return cues;
}

export function vidSparkPosition(event, frame) {
  if (event.source !== frame || !['https://vidspark.to', 'https://cdn.vidspark.to'].includes(event.origin)) return null;
  const data = event.data;
  if (data?.source !== 'vidspark-player' || !['play', 'pause', 'ended', 'seeked', 'timeupdate', 'playerstatus'].includes(data.event) ||
      !Number.isFinite(data.currentTime) || data.currentTime < 0) return null;
  return data;
}

export const vidRiftOrigin = 'https://embed.vidrift.net';

export function vidRiftPosition(event, frame, target) {
  if (event.source !== frame || event.origin !== vidRiftOrigin) return null;
  const data = event.data;
  if (Number(data?.tmdbId) !== target.id || data.mediaType !== target.media_type ||
      (target.media_type === 'tv' && (Number(data.season) !== target.season || Number(data.episode) !== target.episode))) return null;
  if (!['vidrift:state', 'vidrift:progress', 'vidrift:unpaused', 'vidrift:paused'].includes(data.type) ||
      !Number.isFinite(data.currentTime) || data.currentTime < 0) return null;
  return { currentTime: data.currentTime, running: data.type !== 'vidrift:paused' && data.paused !== true };
}
