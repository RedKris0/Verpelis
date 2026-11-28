const TIMING = /^(\d{1,3}:)?([0-5]\d):([0-5]\d)[,.](\d{3})\s+-->\s+(\d{1,3}:)?([0-5]\d):([0-5]\d)[,.](\d{3})(?:\s+.*)?$/;

function milliseconds(parts) {
  const [hours = '0:', minutes, seconds, millis] = parts;
  return Number(hours.slice(0, -1)) * 3600000 + Number(minutes) * 60000 + Number(seconds) * 1000 + Number(millis);
}

function timestamp(ms) {
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor(ms / 60000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  const time = [hours, minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':');
  return `${time}.${String(ms % 1000).padStart(3, '0')}`;
}

export function toWebVtt(text, offsetSeconds = 0) {
  const delta = Math.round(offsetSeconds * 1000);
  const blocks = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n[\t ]*\n/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    if (/^(WEBVTT|NOTE|STYLE|REGION)(\s|$)/.test(lines[0])) continue;
    const timeIndex = lines[0].includes('-->') ? 0 : 1;
    const timing = lines[timeIndex]?.trim().match(TIMING);
    if (!timing) continue;
    const start = Math.max(0, milliseconds(timing.slice(1, 5)) + delta);
    const end = milliseconds(timing.slice(5, 9)) + delta;
    if (end <= start) continue;
    const caption = lines.slice(timeIndex + 1).join('\n')
      .replace(/<[^<>]*>/g, '')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .trim();
    if (caption) cues.push({ start, end, caption });
  }
  if (!cues.length) throw new Error('Empty or unsupported subtitle');
  cues.sort((a, b) => a.start - b.start);
  return `WEBVTT\n\n${cues.map(({ start, end, caption }) => `${timestamp(start)} --> ${timestamp(end)}\n${caption}`).join('\n\n')}\n`;
}
