function apiBase(value) {
  if (!value.trim()) return null;
  try {
    const url = new URL(value, location.href);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol === 'https:' || (local && url.protocol === 'http:')) {
      return url.href.replace(/\/$/, '');
    }
  } catch { /* An invalid configuration leaves the manual controls available. */ }
  return null;
}

export function createSubtitleCatalog(baseUrl, onApply) {
  const base = apiBase(baseUrl);
  const form = document.getElementById('subtitle-catalog');
  const search = document.getElementById('subtitle-search');
  const pick = document.getElementById('subtitle-pick');
  const select = document.getElementById('subtitle-track');
  const offset = document.getElementById('subtitle-offset');
  const apply = document.getElementById('subtitle-apply');
  const clear = document.getElementById('subtitle-clear');
  const status = document.getElementById('subtitle-catalog-status');
  let context = null;
  let controller;
  let tracks = [];
  let active = null;

  function busy(value) {
    form.setAttribute('aria-busy', String(value));
    search.disabled = select.disabled = offset.disabled = apply.disabled = clear.disabled = value;
  }

  function reset() {
    controller?.abort();
    controller = null;
    context = null;
    active = null;
    tracks = [];
    form.hidden = pick.hidden = clear.hidden = true;
    select.replaceChildren();
    offset.value = '0';
    status.textContent = '';
    busy(false);
  }

  function show(media, episode, provider) {
    const key = `${provider.id}/${media.media_type}/${media.id}/${episode?.season_number}/${episode?.episode_number}`;
    if (context?.key !== key) reset();
    if (!base || provider.subtitle !== 'vtt') return null;
    context = { key, media, episode };
    form.hidden = false;
    if (active && Date.now() >= active.expiresAt) {
      active = null;
      clear.hidden = true;
      status.textContent = 'El enlace de la pista caducó. Vuelve a aplicarla o busca otra opción.';
    }
    return active;
  }

  async function request(path, options, controller) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    const response = await fetch(`${base}/subtitles/${path}`, { ...options, signal, credentials: 'omit' });
    const data = await response.json().catch(() => null);
    if (data?.code === 'QUOTA_EXHAUSTED') throw new Error('Se agotó la cuota de descargas de OpenSubtitles. Inténtalo más tarde.');
    if (response.status === 429) throw new Error('Hay demasiadas consultas de subtítulos. Espera un momento y vuelve a intentarlo.');
    if (response.status === 410) throw new Error('El enlace caducó. Busca de nuevo para obtener una pista vigente.');
    if (!response.ok) {
      throw new Error(typeof data?.error === 'string' ? data.error : 'El servicio de subtítulos no está disponible.');
    }
    if (!data || typeof data !== 'object') throw new Error('El servicio devolvió una respuesta inesperada.');
    return data;
  }

  async function run(progress, action) {
    controller?.abort();
    const pending = new AbortController();
    controller = pending;
    busy(true);
    status.textContent = progress;
    try {
      await action(pending);
    } catch (error) {
      if (!pending.signal.aborted) {
        status.textContent = error.name === 'TimeoutError' ? 'El servicio de subtítulos tardó demasiado.'
          : error instanceof TypeError ? 'No fue posible conectar con el servicio de subtítulos.' : error.message;
      }
    } finally {
      if (controller === pending) {
        controller = null;
        busy(false);
      }
    }
  }

  search.addEventListener('click', () => {
    if (!context) return;
    const { media, episode } = context;
    const params = new URLSearchParams({ type: media.media_type, tmdbId: media.id });
    if (episode) {
      params.set('season', episode.season_number);
      params.set('episode', episode.episode_number);
    }
    pick.hidden = true;
    run('Buscando pistas en español…', async (pending) => {
      const data = await request(`search?${params}`, {}, pending);
      if (pending.signal.aborted) return;
      if (!Array.isArray(data.tracks)) throw new Error('El servicio devolvió una lista inesperada.');
      tracks = data.tracks.filter((track) => track && typeof track.token === 'string' && typeof track.label === 'string');
      select.replaceChildren(...tracks.map((track, index) => new Option([track.label, track.release].filter(Boolean).join(' · '), index)));
      pick.hidden = !tracks.length;
      status.textContent = tracks.length ? `${tracks.length} ${tracks.length === 1 ? 'pista encontrada' : 'pistas encontradas'}.`
        : 'No encontramos subtítulos en español para este título o episodio.';
    });
  });

  select.addEventListener('change', () => { offset.value = '0'; });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const track = tracks[Number(select.value)];
    if (!context || !track || pick.hidden || apply.disabled) return;
    const offsetSeconds = Number(offset.value);
    if (active?.token === track.token && Date.now() < active.expiresAt) {
      const url = new URL(active.url);
      url.searchParams.set('offset', String(offsetSeconds));
      active.url = url.href;
      status.textContent = 'Ajuste enviado al reproductor.';
      onApply();
      return;
    }
    run('Preparando la pista…', async (pending) => {
      const data = await request('prepare', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: track.token, offsetSeconds }),
      }, pending);
      if (pending.signal.aborted) return;
      const url = typeof data.url === 'string' && URL.canParse(data.url) ? new URL(data.url) : null;
      const expiresAt = Date.parse(data.expiresAt);
      if (url?.protocol !== 'https:' || url.username || url.password || url.origin !== new URL(base).origin
          || !/\.vtt$/i.test(url.pathname) || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        throw new Error('El servicio devolvió un enlace de subtítulos inválido o caducado.');
      }
      active = { url: url.href, expiresAt, label: track.label, token: track.token };
      clear.hidden = false;
      status.textContent = 'Pista enviada al reproductor. Selecciónala en el menú de subtítulos si hace falta.';
      onApply();
    });
  });

  function clearTrack() {
    controller?.abort();
    controller = null;
    active = null;
    clear.hidden = true;
    status.textContent = '';
    busy(false);
  }

  clear.addEventListener('click', () => {
    clearTrack();
    onApply();
    search.focus();
  });

  return { show, reset, clearTrack };
}
