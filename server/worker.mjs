import { toWebVtt } from './webvtt.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const minute = 60_000;
const labels = new Map([['ea', 'Español latino'], ['es', 'Español'], ['sp', 'Español de España'], ['es-419', 'Español latino']]);
const preparing = new Map();

class ServiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function invalid(message) {
  return new ServiceError(400, 'INVALID_REQUEST', message);
}

function unavailable() {
  return new ServiceError(502, 'UNAVAILABLE', 'El servicio de subtítulos no está disponible en este momento.');
}

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function boundedNumber(value, min, max) {
  if (!/^\d+$/.test(value ?? '')) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function encryptionKey(secret) {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(data, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(data)));
  return `${base64url(iv)}.${base64url(new Uint8Array(ciphertext))}`;
}

async function readTicket(token, kind, key) {
  if (typeof token !== 'string' || token.length > 2500 || !/^[\w-]{16}\.[\w-]+$/.test(token)) {
    throw invalid('La selección de subtítulo no es válida.');
  }
  const decode = (part) => Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
  let ticket;
  try {
    const [iv, ciphertext] = token.split('.').map(decode);
    ticket = JSON.parse(decoder.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)));
  } catch {
    throw invalid('La selección de subtítulo no es válida.');
  }
  if (ticket.kind !== kind || !Number.isSafeInteger(ticket.expiresAt)) throw invalid('La selección de subtítulo no es válida.');
  if (ticket.expiresAt <= Date.now()) {
    throw new ServiceError(410, 'EXPIRED', 'El enlace de subtítulo caducó. Busca la pista nuevamente.');
  }
  return ticket;
}

async function fetchAllowed(url, options, allows) {
  const signal = AbortSignal.timeout(8000);
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!allows(url)) throw unavailable();
    const response = await fetch(url, { ...options, redirect: 'manual', signal });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const destination = response.headers.get('Location');
    await response.body?.cancel();
    if (!destination || (options.method === 'POST' && ![307, 308].includes(response.status))) throw unavailable();
    url = new URL(destination, url);
  }
  throw unavailable();
}

async function limitedText(message, maxBytes) {
  if (!message.body || Number(message.headers.get('Content-Length')) > maxBytes) throw unavailable();
  const reader = message.body.getReader();
  let received = 0;
  let content = '';
  const streamDecoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) return content + streamDecoder.decode();
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw unavailable();
    }
    content += streamDecoder.decode(value, { stream: true });
  }
}

async function api(env, pathname, { query, body } = {}) {
  const host = env.OPENSUBTITLES_HOST === 'vip-api.opensubtitles.com' ? env.OPENSUBTITLES_HOST : 'api.opensubtitles.com';
  const url = new URL(`https://${host}/api/v1/${pathname}`);
  if (query) {
    url.search = new URLSearchParams(query);
    url.searchParams.sort();
  }
  const headers = { 'Api-Key': env.OPENSUBTITLES_API_KEY, 'User-Agent': env.OPENSUBTITLES_USER_AGENT || 'Pelisnow v1.0.0', Accept: 'application/json' };
  if (env.OPENSUBTITLES_TOKEN) headers.Authorization = `Bearer ${env.OPENSUBTITLES_TOKEN}`;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetchAllowed(url, {
    headers, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
  }, (target) => !target.username && !target.password && target.origin === url.origin && target.pathname.replace(/\/$/, '') === url.pathname);
  if (response.status === 429 || (pathname === 'download' && response.status === 406)) {
    throw new ServiceError(429, 'QUOTA_EXHAUSTED', 'OpenSubtitles alcanzó su límite. Inténtalo más tarde.');
  }
  if (!response.ok) throw unavailable();
  return JSON.parse(await limitedText(response, 1_000_000));
}

async function search(url, env, key) {
  const type = url.searchParams.get('type');
  const tmdbId = boundedNumber(url.searchParams.get('tmdbId'), 1, 2147483647);
  const season = boundedNumber(url.searchParams.get('season'), 0, 999);
  const episode = boundedNumber(url.searchParams.get('episode'), 1, 10000);
  if (!tmdbId || !['movie', 'tv'].includes(type) || (type === 'tv' && (season === null || episode === null))) {
    throw invalid('Indica una película o un episodio válido.');
  }
  const query = { languages: 'ea,es,sp', foreign_parts_only: 'exclude' };
  if (type === 'movie') Object.assign(query, { tmdb_id: tmdbId, type: 'movie' });
  else Object.assign(query, { parent_tmdb_id: tmdbId, season_number: season, episode_number: episode, type: 'episode' });
  const result = await api(env, 'subtitles', { query });
  if (!Array.isArray(result.data)) throw unavailable();
  const tracks = result.data.flatMap(({ attributes: item }) => {
    const id = item?.files?.[0]?.file_id;
    const language = item?.language?.toLowerCase();
    const details = item?.feature_details;
    const wrongTitle = type === 'movie'
      ? details?.tmdb_id != null && Number(details.tmdb_id) !== tmdbId
      : (details?.parent_tmdb_id != null && Number(details.parent_tmdb_id) !== tmdbId)
        || (details?.season_number != null && Number(details.season_number) !== season)
        || (details?.episode_number != null && Number(details.episode_number) !== episode);
    if (!Number.isSafeInteger(id) || id < 1 || !labels.has(language) || item.files.length !== 1 || wrongTitle || item.foreign_parts_only) return [];
    const release = String(item.release || item.files[0].file_name || '').slice(0, 180);
    return [{ id, language, release, label: labels.get(language), downloads: Number(item.download_count) || 0 }];
  });
  tracks.sort((a, b) => Number(b.label === 'Español latino') - Number(a.label === 'Español latino') || b.downloads - a.downloads);
  const unique = [...new Map(tracks.map((item) => [item.id, item])).values()];
  const selected = unique.slice(0, 12);
  const general = unique.find((item) => item.language === 'es');
  if (general && !selected.includes(general)) selected[selected.length - 1] = general;
  const expiresAt = Date.now() + 30 * minute;
  return Promise.all(selected.map(async ({ id, label, language, release }) => ({
    id, label, language, release, token: await seal({ kind: 'file', id, label, expiresAt }, key),
  })));
}

function isDownloadUrl(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password
    && (url.hostname === 'opensubtitles.com' || url.hostname.endsWith('.opensubtitles.com'));
}

function offset(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 30) {
    throw invalid('El ajuste debe estar entre -30 y 30 segundos.');
  }
  return Math.round(value * 1000) / 1000;
}

async function requestDownload(env, id) {
  // Collapse simultaneous requests only. OpenSubtitles download URLs are temporary.
  if (preparing.has(id)) return preparing.get(id);
  const result = api(env, 'download', { body: { file_id: id } });
  preparing.set(id, result);
  try {
    return await result;
  } finally {
    preparing.delete(id);
  }
}

async function prepare(request, url, env, key, ip) {
  if (Number(request.headers.get('Content-Length')) > 4096 || !request.headers.get('Content-Type')?.startsWith('application/json')) {
    throw invalid('Envía una selección en formato JSON.');
  }
  let body;
  try {
    body = JSON.parse(await limitedText(request, 4096));
  } catch {
    throw invalid('Envía una selección en formato JSON.');
  }
  const adjustment = offset(body?.offsetSeconds ?? 0);
  const ticket = await readTicket(body?.token, 'file', key);
  await allowRate(env.PREPARE_LIMIT, ip);
  await allowRate(env.SERVICE_LIMIT, 'downloads');
  const result = await requestDownload(env, ticket.id);
  if (typeof result.link !== 'string' || result.link.length > 1100 || !isDownloadUrl(new URL(result.link))) throw unavailable();
  const expiresAt = Date.now() + 120 * minute;
  const playbackUrl = new URL('/subtitles/track.vtt', url.origin);
  playbackUrl.searchParams.set('ticket', await seal({ kind: 'track', link: result.link, expiresAt }, key));
  if (adjustment) playbackUrl.searchParams.set('offset', adjustment);
  return { url: playbackUrl.href, expiresAt: new Date(expiresAt).toISOString(), label: ticket.label };
}

async function allowRate(binding, key) {
  if (!binding) throw unavailable();
  if (!(await binding.limit({ key })).success) {
    throw new ServiceError(429, 'RATE_LIMITED', 'Demasiadas solicitudes de subtítulos. Espera un minuto.');
  }
}

async function track(url, key) {
  const adjustment = offset(Number(url.searchParams.get('offset') ?? 0));
  const ticket = await readTicket(url.searchParams.get('ticket'), 'track', key);
  const upstream = await fetchAllowed(new URL(ticket.link), { headers: { Accept: 'text/vtt, text/plain, application/x-subrip' } }, isDownloadUrl);
  if ([403, 404, 410].includes(upstream.status)) throw new ServiceError(410, 'EXPIRED', 'El archivo de subtítulos ya no está disponible.');
  if (!upstream.ok) throw unavailable();
  try {
    return toWebVtt(await limitedText(upstream, 512_000), adjustment);
  } catch {
    throw new ServiceError(502, 'INVALID_SUBTITLE', 'El archivo de subtítulos tiene un formato incompatible.');
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isTrack = url.pathname === '/subtitles/track.vtt';
    const isSearch = url.pathname === '/subtitles/search';
    const isPrepare = url.pathname === '/subtitles/prepare';
    if (!isTrack && !isSearch && !isPrepare) return json({ error: 'Ruta no encontrada.', code: 'NOT_FOUND' }, 404);
    const origin = request.headers.get('Origin');
    const allowed = (env.FRONTEND_ORIGINS || '').split(',').map((item) => item.trim());
    if (!isTrack && (!origin || !allowed.includes(origin))) return json({ error: 'Origen no autorizado.', code: 'FORBIDDEN_ORIGIN' }, 403);
    const method = isPrepare ? 'POST' : 'GET';
    const cors = {
      'Access-Control-Allow-Origin': isTrack ? '*' : origin,
      'Access-Control-Allow-Methods': `${method}, OPTIONS`,
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== method) return json({ error: 'Método no permitido.', code: 'METHOD_NOT_ALLOWED' }, 405, { ...cors, Allow: `${method}, OPTIONS` });
    try {
      if (!env.OPENSUBTITLES_API_KEY || (env.SUBTITLE_SIGNING_SECRET || '').length < 32) {
        throw new ServiceError(503, 'NOT_CONFIGURED', 'El servicio de subtítulos todavía no está configurado.');
      }
      const key = await encryptionKey(env.SUBTITLE_SIGNING_SECRET);
      const ip = request.headers.get('CF-Connecting-IP') || 'local';
      if (isTrack) {
        await allowRate(env.TRACK_LIMIT, ip);
        const webvtt = await track(url, key);
        return new Response(webvtt, { headers: { ...cors, 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
      }
      if (isPrepare) return json(await prepare(request, url, env, key, ip), 200, cors);
      await allowRate(env.SEARCH_LIMIT, ip);
      return json({ tracks: await search(url, env, key) }, 200, cors);
    } catch (error) {
      const failure = error instanceof ServiceError ? error : unavailable();
      return json({ error: failure.message, code: failure.code }, failure.status, cors);
    }
  },
};
