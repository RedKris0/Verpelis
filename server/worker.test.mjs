import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.mjs';
import { toWebVtt } from './webvtt.mjs';

const origin = 'https://frontend.example';
const service = 'https://subtitles.example';
const limit = { limit: async () => ({ success: true }) };
const env = {
  FRONTEND_ORIGINS: origin,
  OPENSUBTITLES_API_KEY: 'mock-key',
  SUBTITLE_SIGNING_SECRET: 'test-signing-secret-at-least-32-chars',
  SEARCH_LIMIT: limit,
  PREPARE_LIMIT: limit,
  SERVICE_LIMIT: limit,
  TRACK_LIMIT: limit,
};

const subtitle = '1\r\n00:00:01,000 --> 00:00:03,000\r\n<i>Prueba</i>\r\n';

test('search, prepare and adjust an episode subtitle without downloading it twice', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url.pathname);
    if (url.pathname.endsWith('/subtitles')) {
      assert.equal(url.searchParams.get('parent_tmdb_id'), '71912');
      assert.equal(url.searchParams.get('season_number'), '0');
      assert.equal(url.searchParams.get('episode_number'), '2');
      assert.equal(url.searchParams.get('languages'), 'ea,es,sp');
      return Response.json({ data: ['es', 'ea', 'ea'].map((language, index) => ({ attributes: {
        language,
        release: 'WEB-DL',
        files: [{ file_id: index + 1 }],
        feature_details: { parent_tmdb_id: 71912, season_number: 0, episode_number: index === 2 ? 3 : 2 },
      } })) });
    }
    if (url.pathname === '/api/v1/download') {
      assert.deepEqual(JSON.parse(options.body), { file_id: 2 });
      assert.equal(options.headers['Api-Key'], 'mock-key');
      return Response.json({ link: 'https://www.opensubtitles.com/download/test/prueba.srt' });
    }
    assert.equal(url.host, 'www.opensubtitles.com');
    assert.equal(options.headers['Api-Key'], undefined);
    return new Response(subtitle);
  });
  const response = await worker.fetch(new Request(`${service}/subtitles/search?type=tv&tmdbId=71912&season=0&episode=2`, { headers: { Origin: origin } }), env);
  assert.equal(response.status, 200);
  const { tracks } = await response.json();
  assert.deepEqual(tracks.map((item) => item.language), ['ea', 'es']);

  const prepare = (token) => worker.fetch(new Request(`${service}/subtitles/prepare`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  }), env);
  const [iv, value] = tracks[0].token.split('.');
  const invalid = `${iv}.${value[0] === 'a' ? 'b' : 'a'}${value.slice(1)}`;
  assert.equal((await prepare(invalid)).status, 400);
  assert.deepEqual(requests, ['/api/v1/subtitles']);

  const prepared = await prepare(tracks[0].token);
  assert.equal(prepared.status, 200);
  const { url, expiresAt } = await prepared.json();
  assert.ok(Date.parse(expiresAt) > Date.now());
  assert.equal(new URL(url).pathname, '/subtitles/track.vtt');
  assert.ok(!url.includes('opensubtitles.com'));
  const firstTrack = await worker.fetch(new Request(url), env);
  assert.equal(firstTrack.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(firstTrack.headers.get('Content-Type'), /text\/vtt/);
  assert.match(await firstTrack.text(), /00:00:01\.000 --> 00:00:03\.000\nPrueba/);
  const shifted = new URL(url);
  shifted.searchParams.set('offset', '-1.5');
  const shiftedTrack = await worker.fetch(new Request(shifted), env);
  assert.match(await shiftedTrack.text(), /00:00:00\.000 --> 00:00:01\.500\nPrueba/);
  assert.deepEqual(requests, ['/api/v1/subtitles', '/api/v1/download', '/download/test/prueba.srt', '/download/test/prueba.srt']);
});

test('rejects an upstream redirect outside the allowlist before forwarding secrets', async (t) => {
  const request = new Request(`${service}/subtitles/search?type=movie&tmdbId=42`, { headers: { Origin: origin } });
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url.searchParams.get('tmdb_id'), '42');
    return Response.redirect('https://untrusted.example/api/v1/subtitles');
  });
  assert.equal((await worker.fetch(request, env)).status, 502);
  assert.equal(fetch.mock.callCount(), 1);
  const blocked = await worker.fetch(request, { ...env, SEARCH_LIMIT: { limit: async () => ({ success: false }) } });
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).code, 'RATE_LIMITED');
  const foreign = new Request(request.url, { headers: { Origin: 'https://untrusted.example' } });
  assert.equal((await worker.fetch(foreign, env)).status, 403);
  assert.equal(fetch.mock.callCount(), 1);
});

test('normalizes WebVTT and rejects unsupported files', () => {
  assert.equal(toWebVtt('WEBVTT\n\n00:01.000 --> 00:02.000\nCaption\n', 0.5), 'WEBVTT\n\n00:00:01.500 --> 00:00:02.500\nCaption\n');
  assert.throws(() => toWebVtt('<!doctype html>'));
});
