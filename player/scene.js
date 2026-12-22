// Выбор сцены: чистая логика без Spotify и браузера, чтобы плеер можно было заменить.
export const SCENES = {
  forest: 'Природа', bad: 'Дождь или снег', night: 'Ночная дорога', train: 'За городом', city: 'По городу',
};
const HOLD = 120000; // новая сцена должна продержаться 2 минуты

// Сетка из OpenStreetMap: 0 ничего, 1 лес, 2 парк или вода; по 2 бита на клетку ~200 м.
export function cellAt(map, lat, lon) {
  const r = Math.floor((lat - 51.6) / 0.002), c = Math.floor((lon - 20) / 0.003);
  if (r < 0 || r >= 600 || c < 0 || c >= 733) return 0;
  const i = r * 733 + c;
  return (map[i >> 2] >> ((i & 3) * 2)) & 3;
}

export const kmFromCentre = (lat, lon) => Math.hypot((lat - 52.2297) * 111.2, (lon - 21.0122) * 68.2);

export const isBadWeather = code => code >= 51 && code <= 99;

// Редкое важнее: природа → непогода → ночь → за городом / город.
export function pickScene({ cell = 0, code = 0, hour, km = null }) {
  if (cell) return 'forest';
  if (isBadWeather(code)) return 'bad';
  if (hour >= 21 || hour < 5) return 'night';
  // shortcut: город = круг 8,5 км от центра, заменить границей Варшавы, если проба удастся
  return km !== null && km > 8.5 ? 'train' : 'city';
}

export class Stable {
  scene = null; next = null; since = 0;
  update(raw, now) {
    if (!this.scene || raw === this.scene) { this.scene = raw; this.next = null; return raw; }
    if (raw !== this.next) { this.next = raw; this.since = now; }
    if (now - this.since >= HOLD) { this.scene = raw; this.next = null; }
    return this.scene;
  }
  reset() { this.scene = this.next = null; }
}
