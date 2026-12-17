// Draws the cards in the guides from the default settings, so the times in the
// pictures are the real ones. Run it after changing either:
//
//   node components/adaptive-sensor/images/draw.mjs
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULTS } from '../settings.mjs';

const { minutes, warning, undo } = DEFAULTS.day;

// Colours from LumiHue. The card is dark on both light and dark pages.
const CARD = '#30393f',
  BORDER = '#46535b',
  TRACK = '#111518',
  UNDO_TRACK = '#555d62',
  TEXT = '#f2f4f2',
  MUTED = '#a8b5bc',
  LIME = '#dcf99d';

const WIDTH = 480,
  HEIGHT = 224,
  LEFT = 20,
  RIGHT = WIDTH - LEFT,
  BAR_Y = 102,
  BAR = 12.8, // also how far the undo bar is tucked in under the waiting bar
  UNDO_WIDTH = 0.18 * (RIGHT - LEFT),
  UNDO_X = RIGHT - UNDO_WIDTH,
  WAIT_WIDTH = UNDO_X + BAR - LEFT;

const n = (value) => String(Math.round(value * 10) / 10);
const clock = (m) => `${Math.floor(m)}:${String(Math.round((m % 1) * 60)).padStart(2, '0')}`;
const text = (x, y, size, fill, content, more = '') =>
  `<text x="${n(x)}" y="${n(y)}" font-size="${size}" fill="${fill}"${more}>${content}</text>`;
const bar = (x, width, fill, more = '') =>
  `<rect x="${n(x)}" y="${BAR_Y}" width="${n(width)}" height="${BAR}" rx="${BAR / 2}" fill="${fill}"${more}/>`;

function label(center, name, time, color) {
  const bold = color === MUTED ? '' : ' font-weight="700"';
  return [
    text(center, BAR_Y + 33, 12, color, name, ` text-anchor="middle"${bold}`),
    text(center, BAR_Y + 50, 12, color, `${time} min`, ` text-anchor="middle"${bold}`),
  ];
}

// `quiet` is minutes since the last activity, or null while there is activity.
function card({ title, step, quiet, last }) {
  const total = minutes[step],
    out = quiet !== null && quiet >= total,
    part = quiet === null ? 'on' : out ? 'undo' : quiet >= total - warning ? 'extend' : 'on',
    warningWidth = (WAIT_WIDTH * warning) / total,
    warningX = LEFT + WAIT_WIDTH - warningWidth,
    r = BAR / 2,
    active = quiet === null,
    status = active
      ? 'waiting for quiet, then the countdown starts'
      : out
        ? 'off, move to bring the light back'
        : `${clock(total - quiet)} min until the light turns off`;
  const icon = [4.5, 8].map(
    (radius) =>
      `M${n(28 + radius * 0.7)} ${n(181 - radius * 0.7)}a${radius} ${radius} 0 0 1 0 ${n(radius * 1.4)}` +
      `M${n(28 - radius * 0.7)} ${n(181 - radius * 0.7)}a${radius} ${radius} 0 0 0 0 ${n(radius * 1.4)}`,
  );
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" font-family="Arial, Helvetica, sans-serif">`,
    `<title>${title}</title>`,
    `<defs><pattern id="warning" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="2" height="6" fill="${MUTED}" opacity="0.45"/></pattern></defs>`,
    `<rect x="1" y="1" width="${WIDTH - 2}" height="${HEIGHT - 2}" rx="12" fill="${CARD}" stroke="${active ? LIME : BORDER}" stroke-width="${active ? 2 : 1}"/>`,
    text(LEFT, 34, 14, MUTED, `Status: ${status}`),
    text(LEFT, 62, 17, TEXT, `Waiting time: ${total} minutes`),
    text(LEFT, 86, 13, MUTED, `The last ${warning} minutes are dimmed as a warning.`),
    bar(UNDO_X, UNDO_WIDTH, UNDO_TRACK),
    ...(out ? [bar(UNDO_X + BAR, ((UNDO_WIDTH - BAR) * (quiet - total)) / undo, MUTED)] : []),
    ...(out ? [bar(LEFT, WAIT_WIDTH, CARD)] : []), // or the undo bar shines through
    `<g${out ? ' opacity="0.6"' : ''}>`,
    bar(LEFT, WAIT_WIDTH, TRACK),
    `<path d="M${n(warningX)} ${BAR_Y}H${n(LEFT + WAIT_WIDTH - r)}a${r} ${r} 0 0 1 0 ${BAR}H${n(warningX)}a${r} ${r} 0 0 0 0 -${BAR}z" fill="url(#warning)"/>`,
    '</g>',
    ...(out ? [] : [bar(LEFT, Math.max(BAR, (WAIT_WIDTH * (quiet ?? 0)) / total), LIME)]),
    ...label((LEFT + warningX) / 2, 'On', total - warning, part === 'on' ? LIME : MUTED),
    ...label(warningX + warningWidth / 2, 'Extend', warning, part === 'extend' ? LIME : MUTED),
    ...label((UNDO_X + BAR + RIGHT) / 2, 'Undo', undo, part === 'undo' ? TEXT : MUTED),
    `<path d="${icon.join('')}" fill="none" stroke="${active ? LIME : MUTED}" stroke-width="1.5" stroke-linecap="round"/>`,
    `<circle cx="28" cy="181" r="1.6" fill="${active ? LIME : MUTED}"/>`,
    text(46, 186, 14, active ? LIME : MUTED, active ? 'Activity' : 'No activity right now', ' font-weight="700"'),
    text(LEFT, 208, 13, active ? LIME : MUTED, `Last activity: ${last} · Sensor by the door`),
    '</svg>',
    '',
  ].join('\n');
}

const [first, second] = minutes;
// One evening: quiet, dimmed, still there, gone.
export const PICTURES = Object.freeze({
  'counting-down.svg': card({
    title: 'The countdown runs',
    step: 0,
    quiet: first / 3,
    last: '19:40:12',
  }),
  'dimmed.svg': card({
    title: 'The light is dimmed as a warning',
    step: 0,
    quiet: first - 0.4 * warning,
    last: '19:40:12',
  }),
  'stays-longer.svg': card({
    title: 'Someone moved, and the light stays longer',
    step: 1,
    quiet: null,
    last: '19:53:20',
  }),
  'gone-out.svg': card({
    title: 'The light has gone out and can still come back',
    step: 1,
    quiet: second + undo / 3,
    last: '19:53:20',
  }),
});

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  for (const [name, svg] of Object.entries(PICTURES))
    fs.writeFileSync(new URL(name, import.meta.url), svg);
