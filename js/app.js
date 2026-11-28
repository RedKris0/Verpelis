import { APP_NAME, SUBTITLES_API_BASE_URL, TMDB_API_KEY } from './config.js';
import { playbackUrl, providers } from './providers.js';
import { createSubtitleCatalog } from './subtitles.js';

const $ = (id) => document.getElementById(id);
const results = $('results');
const dialog = $('detail-dialog');
const player = $('player');
const subtitleCatalog = createSubtitleCatalog(SUBTITLES_API_BASE_URL, () => play({ resume: true }));
let currentPage = 0;
let totalPages = 0;
let currentQuery = '';
let currentMediaType = 'all';
let debounceTimer;
let selected = null;
let opener = null;
let searchController;
let detailController;
let seasonController;
let seasons = [];
let episodes = [];
let loadingSeason = false;
let subtitleLanguage = readStorage('fotograma.subtitleLanguage', '');
if (!['es', 'en'].includes(subtitleLanguage)) subtitleLanguage = '';
let subtitleVtt = '';
let playbackKey = '';
let vidLinkProgress = null;
let history = readStorage('fotograma.history', []);
if (!Array.isArray(history)) history = [];
history = history.filter((item) => item && Number.isSafeInteger(item.id) && item.id > 0 && ['movie', 'tv'].includes(item.media_type)).slice(0, 18);
let providerId = readStorage('fotograma.provider', providers[0]?.id);
if (!providers.some((provider) => provider.id === providerId)) providerId = providers[0]?.id;
let safeModes = readStorage('fotograma.safeModes', {});
if (!safeModes || typeof safeModes !== 'object' || Array.isArray(safeModes)) safeModes = {};

document.title = `${APP_NAME} — Tu próxima gran historia`;
document.querySelector('[property="og:title"]').content = document.title;
document.querySelectorAll('[data-app-name]').forEach((node) => { node.textContent = APP_NAME; });
providers.forEach((provider) => $('provider').add(new Option(provider.nombre, provider.id)));
$('provider').value = providerId || '';
$('rotate-provider').disabled = providers.length < 2;
$('subtitle-language').value = subtitleLanguage;

function readStorage(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

function writeStorage(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { message('storage-warning', 'El navegador no permite guardar los datos locales. Tus cambios se conservarán solo durante esta sesión.'); }
}

function renderHistory() {
  $('history').hidden = !history.length;
  $('history-link').hidden = !history.length;
  $('history-results').replaceChildren(...history.map(card));
}

function saveHistory(episode) {
  const entry = {
    id: selected.id, media_type: selected.media_type, title: titleOf(selected),
    release_date: selected.release_date || selected.first_air_date,
    poster_path: selected.poster_path, vote_average: selected.vote_average,
    season: episode?.season_number, episode: episode?.episode_number,
  };
  history = [entry, ...history.filter((item) => item.id !== entry.id || item.media_type !== entry.media_type)].slice(0, 18);
  writeStorage('fotograma.history', history);
  renderHistory();
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function message(id, text = '') {
  $(id).textContent = text;
  $(id).hidden = !text;
}

async function tmdb(path, params = {}, signal) {
  const key = TMDB_API_KEY.trim();
  if (!key) throw new Error('La API key de TMDB no es válida, revisa js/config.js');
  const url = new URL(`https://api.themoviedb.org/3${path}`);
  url.search = new URLSearchParams({ api_key: key, language: 'es-ES', ...params });
  const timeout = AbortSignal.timeout(12000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(url, { signal: requestSignal });
    if (response.status === 401) throw new Error('La API key de TMDB no es válida, revisa js/config.js');
    if (response.status === 429) throw new Error('TMDB ha recibido demasiadas consultas. Espera unos segundos y vuelve a intentarlo.');
    if (response.status === 404) throw new Error('Este título o temporada ya no está disponible en TMDB.');
    if (!response.ok) throw new Error('TMDB no está disponible en este momento. Vuelve a intentarlo en unos minutos.');
    const data = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SyntaxError();
    return data;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timeout.aborted) throw new Error('TMDB tardó demasiado en responder. Revisa tu conexión y vuelve a intentarlo.');
    if (error instanceof TypeError) throw new Error('No pudimos conectar con TMDB. Revisa tu conexión a internet y vuelve a intentarlo.');
    if (error instanceof SyntaxError) throw new Error('TMDB devolvió una respuesta inesperada. Vuelve a intentarlo.');
    throw error;
  }
}

function titleOf(item) { return [item.title, item.name].find((value) => typeof value === 'string' && value.trim()) || 'Título sin nombre'; }
function yearOf(item) { return [item.release_date, item.first_air_date].find((value) => typeof value === 'string' && /^\d{4}-/.test(value))?.slice(0, 4) || 'Sin fecha'; }
function ratingOf(item) { return Number.isFinite(item.vote_average) && item.vote_average > 0 ? `★ ${item.vote_average.toFixed(1)}` : 'Sin valoración'; }

function poster(item) {
  const fallback = element('div', 'poster-fallback', 'Sin póster');
  if (typeof item.poster_path !== 'string' || !/^\/[\w.-]+$/.test(item.poster_path)) return fallback;
  const img = element('img', 'poster');
  img.src = `https://image.tmdb.org/t/p/w342${item.poster_path}`;
  img.alt = `Póster de ${titleOf(item)}`;
  img.loading = 'lazy';
  img.width = 342;
  img.height = 513;
  img.addEventListener('error', () => img.replaceWith(fallback), { once: true });
  return img;
}

function card(item) {
  const button = element('button', 'card');
  button.type = 'button';
  button.dataset.mediaKey = `${item.media_type}-${item.id}`;
  const image = element('div', 'poster-wrap');
  image.append(poster(item), element('span', 'badge', item.media_type === 'tv' ? 'Serie' : 'Película'));
  const meta = element('span', 'card-meta');
  meta.append(element('span', '', yearOf(item)), element('span', 'rating', ratingOf(item)));
  if (item.media_type === 'tv' && item.episode > 0) meta.append(element('span', '', `T${item.season} · E${item.episode}`));
  button.append(image, element('span', 'card-title', titleOf(item)), meta);
  button.addEventListener('click', () => openDetail(item, button));
  return button;
}

function renderHeroPosters(items) {
  const hero = $('hero-posters');
  if (hero.childElementCount) return;
  const posters = items.filter((item) => typeof item.poster_path === 'string' && /^\/[\w.-]+$/.test(item.poster_path)).slice(0, 3);
  for (const item of posters) {
    const image = element('img', 'hero-poster');
    image.src = `https://image.tmdb.org/t/p/w342${item.poster_path}`;
    image.alt = '';
    image.width = 342;
    image.height = 513;
    image.decoding = 'async';
    image.addEventListener('error', () => image.remove(), { once: true });
    hero.append(image);
  }
}

async function search(append = false) {
  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  const query = $('q').value.trim();
  const mediaType = $('catalog-filters').querySelector('input:checked').value;
  append = append && query === currentQuery && mediaType === currentMediaType;
  currentQuery = query;
  currentMediaType = mediaType;
  const page = append ? currentPage + 1 : 1;
  $('catalog-title').textContent = query ? `Resultados para «${query}»` : 'Tendencias de la semana';
  $('more').hidden = true;
  $('result-count').textContent = '';
  results.setAttribute('aria-busy', 'true');
  message('status');
  if (!append) {
    results.replaceChildren();
    for (let i = 0; i < 12; i++) {
      const skeleton = element('div', 'skeleton skeleton-card');
      skeleton.setAttribute('aria-hidden', 'true');
      results.append(skeleton);
    }
  }
  try {
    const endpoint = query ? `/search/${mediaType === 'all' ? 'multi' : mediaType}` : `/trending/${mediaType}/week`;
    const data = await tmdb(endpoint, { page, ...(query ? { query } : {}) }, controller.signal);
    if (controller.signal.aborted) return;
    if (!append) results.replaceChildren();
    if (!Array.isArray(data.results)) throw new Error('TMDB devolvió una lista inesperada. Vuelve a intentarlo.');
    const items = data.results
      .filter((item) => item && Number.isSafeInteger(item.id) && item.id > 0)
      .map((item) => mediaType === 'all' ? item : { ...item, media_type: mediaType })
      .filter((item) => ['movie', 'tv'].includes(item.media_type));
    if (!query && !append) renderHeroPosters(items);
    results.append(...items.map(card));
    currentPage = page;
    totalPages = Math.min(data.total_pages || 0, 500);
    const count = results.children.length;
    $('result-count').textContent = count === 1 ? '1 título' : `${count} títulos`;
    $('more').hidden = currentPage >= totalPages;
    if (!count) message('status', query ? 'Sin resultados. Prueba otro título o cambia el filtro.' : 'No hay títulos en esta categoría por ahora.');
  } catch (error) {
    if (controller.signal.aborted) return;
    if (!append) results.replaceChildren();
    message('status', error.message || 'No pudimos conectar con TMDB. Inténtalo de nuevo.');
    $('more').hidden = !append;
  } finally {
    if (searchController === controller) results.setAttribute('aria-busy', 'false');
  }
}

async function openDetail(item, trigger) {
  detailController?.abort();
  detailController = new AbortController();
  const controller = detailController;
  selected = null;
  playbackKey = '';
  vidLinkProgress = null;
  $('subtitle-settings').open = false;
  seasonController?.abort();
  seasons = [];
  episodes = [];
  $('episode-controls').hidden = true;
  message('episode-status');
  message('player-status');
  $('play').disabled = true;
  opener = trigger;
  $('detail-content').hidden = true;
  $('playback').hidden = true;
  player.removeAttribute('src');
  message('detail-status', 'Preparando tu próxima historia…');
  dialog.showModal();
  document.body.classList.add('modal-open');
  $('close').focus();
  try {
    const detail = await tmdb(`/${item.media_type}/${item.id}`, {}, controller.signal);
    if (controller.signal.aborted) return;
    selected = { ...detail, id: item.id, media_type: item.media_type };
    $('detail-title').textContent = titleOf(selected);
    $('detail-type').textContent = item.media_type === 'tv' ? 'SERIE' : 'PELÍCULA';
    $('detail-meta').textContent = `${yearOf(selected)} · ${ratingOf(selected)}`;
    $('detail-genres').textContent = (Array.isArray(detail.genres) ? detail.genres : []).filter((genre) => genre && typeof genre.name === 'string').map((genre) => genre.name).join(' · ');
    $('detail-overview').textContent = typeof detail.overview === 'string' && detail.overview.trim() ? detail.overview : 'Esta historia todavía no tiene sinopsis disponible.';
    $('detail-poster').replaceChildren(poster(selected));
    $('detail-content').hidden = false;
    message('detail-status');
    if (selected.media_type === 'tv') {
      seasons = (Array.isArray(detail.seasons) ? detail.seasons : []).filter((season) => season && Number.isSafeInteger(season.season_number) && season.season_number >= 0 && season.episode_count > 0).sort((a, b) => a.season_number - b.season_number);
      $('episode-controls').hidden = false;
      $('season').replaceChildren(...seasons.map((season) => new Option(season.name || `Temporada ${season.season_number}`, season.season_number)));
      const saved = history.find((entry) => entry.id === selected.id && entry.media_type === 'tv');
      const initial = seasons.find((season) => season.season_number === saved?.season) || seasons.find((season) => season.season_number > 0) || seasons[0];
      if (initial) {
        $('season').value = String(initial.season_number);
        await loadSeason(saved?.episode);
      } else {
        message('episode-status', 'TMDB todavía no tiene episodios para esta serie.');
        updateEpisodeButtons();
      }
    } else $('play').disabled = !providers.length;
  } catch (error) {
    if (!controller.signal.aborted) message('detail-status', error.message);
  }
}

async function loadSeason(preferredEpisode, last = false) {
  seasonController?.abort();
  const controller = new AbortController();
  seasonController = controller;
  const resume = !$('playback').hidden;
  const season = Number($('season').value);
  vidLinkProgress = null;
  subtitleCatalog.reset();
  player.removeAttribute('src');
  $('now-playing').textContent = '';
  episodes = [];
  loadingSeason = true;
  $('episode').replaceChildren();
  $('episode').disabled = true;
  $('play').disabled = true;
  updateEpisodeButtons();
  message('episode-status', 'Cargando episodios…');
  try {
    const data = await tmdb(`/tv/${selected.id}/season/${season}`, {}, controller.signal);
    if (controller.signal.aborted) return;
    if (data.season_number !== season) throw new Error('TMDB devolvió otra temporada. Selecciona la temporada de nuevo.');
    episodes = (Array.isArray(data.episodes) ? data.episodes : [])
      .filter((episode) => episode?.season_number === season && Number.isSafeInteger(episode.episode_number) && episode.episode_number > 0)
      .sort((a, b) => a.episode_number - b.episode_number);
    $('episode').replaceChildren(...episodes.map((episode) => new Option(`${episode.episode_number}. ${episode.name || 'Sin título'}`, episode.episode_number)));
    const initial = episodes.find((episode) => episode.episode_number === preferredEpisode) || (last ? episodes.at(-1) : episodes[0]);
    if (initial) $('episode').value = String(initial.episode_number);
    message('episode-status', initial ? '' : 'No hay episodios disponibles en esta temporada.');
    $('episode').disabled = !initial;
    $('play').disabled = !initial || !providers.length;
    if (resume && initial) play();
  } catch (error) {
    if (!controller.signal.aborted) message('episode-status', error.message);
  } finally {
    if (seasonController === controller) { loadingSeason = false; updateEpisodeButtons(); }
  }
}

function updateEpisodeButtons() {
  const seasonIndex = seasons.findIndex((season) => season.season_number === Number($('season').value));
  const episodeIndex = episodes.findIndex((episode) => episode.episode_number === Number($('episode').value));
  $('previous').disabled = loadingSeason || episodeIndex < 0 || (seasonIndex === 0 && episodeIndex === 0);
  $('next').disabled = loadingSeason || episodeIndex < 0 || (seasonIndex === seasons.length - 1 && episodeIndex === episodes.length - 1);
}

function moveEpisode(direction) {
  const index = episodes.findIndex((episode) => episode.episode_number === Number($('episode').value));
  if (episodes[index + direction]) {
    $('episode').value = String(episodes[index + direction].episode_number);
    updateEpisodeButtons();
    if (!$('playback').hidden) play();
    return;
  }
  const seasonIndex = seasons.findIndex((season) => season.season_number === Number($('season').value));
  const season = seasons[seasonIndex + direction];
  if (season) { $('season').value = String(season.season_number); loadSeason(undefined, direction < 0); }
}

function play({ resume = false } = {}) {
  const provider = providers.find((entry) => entry.id === providerId);
  if (!selected || !provider) return;
  const episode = selected.media_type === 'tv' ? episodes.find((item) =>
    item.season_number === Number($('season').value) && item.episode_number === Number($('episode').value)) : null;
  if (selected.media_type === 'tv' && !episode) return;
  const key = `${selected.media_type}/${selected.id}/${episode?.season_number}/${episode?.episode_number}`;
  if (key !== playbackKey) {
    subtitleVtt = '';
    playbackKey = key;
  }
  const position = resume && vidLinkProgress?.key === key ? vidLinkProgress.seconds : 0;
  vidLinkProgress = null;
  let url;
  try {
    const track = subtitleCatalog.show(selected, episode, provider);
    url = playbackUrl(provider, selected, episode, {
      language: subtitleLanguage, vtt: track?.url || subtitleVtt, label: track?.label,
    });
    if (url.protocol !== 'https:' || url.origin === location.origin) throw new Error();
    if (provider.id === 'vidlink' && position > 0) url.searchParams.set('startAt', String(position));
  } catch {
    player.removeAttribute('src');
    message('player-status', 'La URL del proveedor no es válida. Revisa js/providers.js y usa una dirección HTTPS de otro origen.');
    return;
  }
  message('player-status');
  $('safe-mode').checked = safeModes[providerId] !== false;
  message('sandbox-note', provider.requiresUnsandboxed && $('safe-mode').checked
    ? 'Este proveedor bloquea la reproducción en modo seguro. Puedes cambiar de proveedor o desactivar el modo seguro si confías en él.'
    : '');
  if ($('safe-mode').checked) player.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-presentation');
  else player.removeAttribute('sandbox');
  $('subtitle-language-field').hidden = provider.subtitle !== 'language';
  $('subtitle-vtt-field').hidden = provider.subtitle !== 'vtt';
  $('subtitle-form').hidden = !provider.subtitle;
  $('subtitle-language').value = subtitleLanguage;
  $('subtitle-vtt').value = subtitleVtt;
  $('subtitle-vtt').setCustomValidity('');
  $('subtitle-help').textContent = {
    language: 'Se pide este idioma al proveedor cuando hay una pista disponible. Puedes cambiarla dentro del video.',
    vtt: 'Usa un enlace público directo al archivo .vtt de este capítulo o película. Se comparte con VidLink al aplicar. Borra el enlace y vuelve a aplicar para quitar la pista.',
  }[provider.subtitle] || 'Elige los subtítulos dentro del reproductor.';
  const episodeTitle = episode ? ` · T${episode.season_number}E${episode.episode_number} · ${episode.name || 'Sin título'}` : '';
  $('now-playing').textContent = `${titleOf(selected)}${episodeTitle} · ${provider.nombre}`;
  player.title = $('now-playing').textContent;
  player.src = url.href;
  if (provider.id === 'vidlink') {
    vidLinkProgress = {
      key, mediaType: selected.media_type, id: selected.id,
      season: episode?.season_number, episode: episode?.episode_number,
      seconds: position,
    };
  }
  $('playback').hidden = false;
  saveHistory(episode);
  $('playback').scrollIntoView({ block: 'nearest' });
}

window.addEventListener('message', (message) => {
  const progress = vidLinkProgress;
  if (!progress || message.origin !== 'https://vidlink.pro' || message.source !== player.contentWindow
      || message.data?.type !== 'PLAYER_EVENT') return;
  const data = message.data.data;
  if (!data || data.mtmdbId !== progress.id || data.mediaType !== progress.mediaType) return;
  if (data.mediaType === 'tv' && (data.season !== progress.season || data.episode !== progress.episode)) return;
  const { event, currentTime, duration } = data;
  if (!['play', 'pause', 'seeked', 'ended', 'timeupdate'].includes(event)
      || !Number.isFinite(duration) || duration <= 0 || duration > 24 * 60 * 60
      || !Number.isFinite(currentTime) || currentTime < 0 || currentTime > duration) return;
  progress.seconds = event === 'ended' || currentTime === duration ? 0 : Math.floor(currentTime);
});

$('search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  clearTimeout(debounceTimer);
  search();
  $('catalog').scrollIntoView({ block: 'start' });
});
$('q').addEventListener('input', () => {
  clearTimeout(debounceTimer);
  searchController?.abort();
  $('more').hidden = true;
  debounceTimer = setTimeout(() => search(), 350);
});
$('more').addEventListener('click', () => { clearTimeout(debounceTimer); search(true); });
$('catalog-filters').addEventListener('change', () => { clearTimeout(debounceTimer); search(); });
$('play').addEventListener('click', play);
$('season').addEventListener('change', () => loadSeason());
$('episode').addEventListener('change', () => { updateEpisodeButtons(); if (!$('playback').hidden) play(); });
$('previous').addEventListener('click', () => moveEpisode(-1));
$('next').addEventListener('click', () => moveEpisode(1));
$('provider').addEventListener('change', () => {
  providerId = $('provider').value;
  writeStorage('fotograma.provider', providerId);
  play();
});
$('subtitle-vtt').addEventListener('input', (event) => event.target.setCustomValidity(''));
$('subtitle-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const provider = providers.find((entry) => entry.id === providerId);
  if (!player.hasAttribute('src')) return;
  if (provider?.subtitle === 'vtt') {
    const input = $('subtitle-vtt');
    const value = input.value.trim();
    const url = URL.canParse(value) ? new URL(value) : null;
    if (value && (url?.protocol !== 'https:' || url.username || url.password || !/\.vtt$/i.test(url.pathname))) {
      input.setCustomValidity('Introduce un enlace HTTPS directo a un archivo .vtt.');
      input.reportValidity();
      return;
    }
    subtitleCatalog.clearTrack();
    subtitleVtt = value;
  } else if (provider?.subtitle === 'language') {
    subtitleLanguage = $('subtitle-language').value;
    writeStorage('fotograma.subtitleLanguage', subtitleLanguage);
  }
  play({ resume: true });
});
$('safe-mode').addEventListener('change', () => {
  safeModes[providerId] = $('safe-mode').checked;
  writeStorage('fotograma.safeModes', safeModes);
  player.removeAttribute('src');
  play();
});
$('rotate-provider').addEventListener('click', () => {
  const index = providers.findIndex((provider) => provider.id === providerId);
  $('provider').value = providers[(index + 1) % providers.length].id;
  $('provider').dispatchEvent(new Event('change'));
});
$('clear-history').addEventListener('click', () => { history = []; writeStorage('fotograma.history', history); renderHistory(); });
$('close').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', (event) => {
  const rect = dialog.getBoundingClientRect();
  if (event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) dialog.close();
});
dialog.addEventListener('close', () => {
  detailController?.abort();
  seasonController?.abort();
  subtitleCatalog.reset();
  vidLinkProgress = null;
  player.removeAttribute('src');
  $('playback').hidden = true;
  document.body.classList.remove('modal-open');
  const returnTarget = opener?.isConnected ? opener : [...$('history-results').children].find((node) => node.dataset.mediaKey === opener?.dataset.mediaKey) || $('q');
  returnTarget.focus();
});
dialog.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab') return;
  const controls = [...dialog.querySelectorAll('button, input, select, summary, a[href], iframe')].filter((node) => !node.disabled && node.getClientRects().length);
  const first = controls[0];
  const last = controls.at(-1);
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});

renderHistory();
search();
