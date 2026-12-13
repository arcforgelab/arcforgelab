import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const endpoint = 'https://git.graia.ru/users/arcforgelab/calendar.json';
const maxBytes = 128 * 1024;
const dayMs = 86_400_000;
const yakutsk = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Yakutsk', year: 'numeric', month: '2-digit', day: '2-digit',
});
const month = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short' });
const dateLabel = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric',
});
const number = new Intl.NumberFormat('en-US');
const levels = [
  { from: 0,  color: '#dbe6eb', label: '0' },
  { from: 1,  color: '#84D3CB', label: '1–4' },
  { from: 5,  color: '#1386DF', label: '5–9' },
  { from: 10, color: '#1065C8', label: '10–19' },
  { from: 20, color: '#062441', label: '20+' },
];

async function publicCalendar() {
  const response = await fetch(endpoint, {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || !response.body) {
    throw new Error('GitLab calendar request failed (HTTP ' + response.status + ').');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('GitLab calendar exceeds the response limit.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    // Do not include any part of a malformed response in CI logs.
    throw new Error('GitLab did not return a valid JSON calendar.');
  }
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

function parseDay(key) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
    const ms = Date.parse(key + 'T00:00:00Z');
    if (Number.isFinite(ms) && isoDay(ms) === key) return ms;
  }
  throw new Error('Invalid date in calendar.');
}

function rollingYear(data, now) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Expected a calendar keyed by date.');
  }
  // Keys are already civil dates. Only the clock needs conversion to Yakutsk.
  // UTC here is a day counter, independent of the server or runner time zone.
  const end = parseDay(yakutsk.format(now));
  const today = new Date(end);
  const year = today.getUTCFullYear() - 1;
  const m = today.getUTCMonth();
  const anniversary = Math.min(today.getUTCDate(), new Date(Date.UTC(year, m + 1, 0)).getUTCDate());
  const start = Date.UTC(year, m, anniversary + 1);
  const days = Array((end - start) / dayMs + 1).fill(0);
  let total = 0;
  let active = 0;
  for (const [key, count] of Object.entries(data)) {
    const date = parseDay(key);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid daily event count.');
    if (date < start || date > end || count === 0) continue;
    total += count;
    active++;
    days[(date - start) / dayMs] = count;
  }
  if (!Number.isSafeInteger(total) || total === 0) {
    throw new Error('No usable activity for the displayed year. Keeping the previous calendar.');
  }
  return { start, end, days, active, total };
}

const px = (x) => Number(x.toFixed(2));
const tile = (x, y, size, fill) =>
  `<rect x="${px(x)}" y="${px(y)}" width="${px(size)}" height="${px(size)}" rx="2.7" fill="${fill}"/>`;

// The first and last week may be partial. Never draw future dates as zeroes.
function calendarGrid(start, days) {
  const mondayOffset = (new Date(start).getUTCDay() + 6) % 7;
  const columns = Math.ceil((days.length + mondayOffset) / 7);
  const pitch = (936 - 68 + 3) / columns;
  const size = pitch - 3;
  const cells = [];
  const months = [];
  for (const [i, count] of days.entries()) {
    const date = new Date(start + i * dayMs);
    const index = i + mondayOffset;
    const x = 68 + Math.floor(index / 7) * pitch;
    const y = 89 + (index % 7) * pitch;
    const { color } = levels.findLast((level) => count >= level.from);
    cells.push(tile(x, y, size, color));
    if (i === 0 || date.getUTCDate() === 1) {
      months.push({ x: Math.min(x, 904), label: month.format(date) });
    }
  }
  // A short fragment of last year's first month may share a column with the next one.
  if (months[1].x - months[0].x < 31) months.shift();
  const labels = months.map(({ x, label }) => `<text x="${px(x)}" y="78">${label}</text>`);
  for (const [i, label] of ['Mon', 'Wed', 'Fri', 'Sun'].entries()) {
    labels.push(`<text x="24" y="${px(89 + i * 2 * pitch + size / 2 + 5)}">${label}</text>`);
  }
  return labels.concat(cells).join('\n');
}

const sunrise = `<g transform="translate(24 15)">
  <circle cx="19" cy="8.5" r="8.5" fill="#fc775a"/>
  <path fill="#f8f6ed" d="M0 15Q9 8 19 12T38 11V25H0Z"/>
  <path fill="#84D3CB" d="M0 15Q8 10 18 13T38 12Q29 19 18 16T0 15Z"/>
  <path fill="#1386DF" d="M0 19Q9 14 19 18T38 16Q30 24 18 21T0 19Z"/>
  <path fill="#062441" d="M0 24Q9 19 19 23T38 21Q29 30 17 26T0 24Z"/>
</g>`;

function legend() {
  const positions = [648, 692, 749, 808, 883];
  return '<text x="631" y="243" text-anchor="end">Events per day</text>' +
    levels.map(({ color, label }, i) => tile(positions[i], 231, 13.5, color) +
      `<text x="${positions[i] + 19}" y="243">${label}</text>`).join('\n');
}

export function renderCalendar(data, now = new Date()) {
  const { start, end, days, total, active } = rollingYear(data, now);
  const sum = number.format(total);
  const events = total === 1 ? 'event' : 'events';
  const activity = active === 1 ? 'active day' : 'active days';
  const updated = dateLabel.format(end);
  const separator = 770 + (3 - String(active).length) * 14;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="264" viewBox="0 0 960 264" role="img" font-family="Arial, 'Liberation Sans', sans-serif" fill="#062441">
<title>SmartOm · GitLab — ${sum} public ${events} on ${active} ${activity}</title>
<desc>Daily public activity from ${dateLabel.format(start)} to ${updated}, Yakutsk time. Columns are weeks starting Monday. Darker squares show more events.</desc>
<rect width="960" height="264" rx="16" fill="#f8f6ed"/>
${sunrise}
<text x="75" y="39" font-size="25" font-weight="700" letter-spacing="-.7">SmartOm · GitLab</text>
<g text-anchor="end" font-size="17" fill="#38566b">
<text x="${separator - 21}" y="39"><tspan font-size="26" font-weight="700" fill="#062441">${sum}</tspan> ${events}</text>
<circle cx="${separator}" cy="31" r="3" fill="#fc775a"/>
<text x="936" y="39"><tspan font-size="26" font-weight="700" fill="#062441">${active}</tspan> ${activity}</text>
</g>
<path d="M24 56H936M24 219H936" fill="none" stroke="#062441" stroke-opacity=".14"/>
<g fill="#38566b" font-size="14">
${calendarGrid(start, days)}
</g>
<g fill="#38566b" font-size="15">
<text x="24" y="243">Past year&#160;&#160;·&#160;&#160;Updated ${updated} (Yakutsk)</text>
${legend()}
</g>
</svg>\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const output = process.argv[2];
    if (!output || process.argv.length !== 3) throw new Error('Usage: node scripts/calendar.mjs OUTPUT_FILE');
    const svg = renderCalendar(await publicCalendar());
    await writeFile(output, svg, 'utf8');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
