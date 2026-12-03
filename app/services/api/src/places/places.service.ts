import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface PlaceResult {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  category?: string;
}

// Offline seed so search still returns Thika landmarks without Nominatim.
const SEED: PlaceResult[] = [
  { id: 'seed-thika-town', name: 'Thika Town', address: 'Thika Town, Kiambu County', lat: -1.0333, lng: 37.0693, category: 'town' },
  { id: 'seed-ananas-mall', name: 'Ananas Mall', address: 'Ananas Mall, Thika', lat: -1.0408, lng: 37.0910, category: 'mall' },
  { id: 'seed-thika-l5', name: 'Thika Level 5 Hospital', address: 'Thika Level 5 Hospital, Thika', lat: -1.0395, lng: 37.0830, category: 'hospital' },
  { id: 'seed-makongeni', name: 'Makongeni', address: 'Makongeni, Thika', lat: -1.0330, lng: 37.0550, category: 'estate' },
  { id: 'seed-section-nine', name: 'Section 9', address: 'Section 9, Thika', lat: -1.0450, lng: 37.0750, category: 'estate' },
  { id: 'seed-blue-post', name: 'Blue Post Hotel', address: 'Blue Post Hotel, Thika', lat: -1.0200, lng: 37.0700, category: 'hotel' },
  { id: 'seed-chania-falls', name: 'Chania Falls', address: 'Chania Falls, Thika', lat: -1.0330, lng: 37.0830, category: 'landmark' },
  { id: 'seed-jkuat', name: 'JKUAT Main Gate', address: 'Jomo Kenyatta University of Agriculture and Technology, Juja', lat: -1.0973, lng: 37.0118, category: 'university' },
  { id: 'seed-ruiru', name: 'Ruiru Town', address: 'Ruiru, Kiambu County', lat: -1.1460, lng: 36.9600, category: 'town' },
  { id: 'seed-thika-bus', name: 'Thika Bus Station', address: 'Thika Bus Station, Thika', lat: -1.0355, lng: 37.0705, category: 'transport' },
  { id: 'seed-makutano', name: 'Makutano', address: 'Makutano, Thika', lat: -1.0404, lng: 37.0739, category: 'estate' },
  { id: 'seed-kenyatta', name: 'Kenyatta Avenue', address: 'Kenyatta Avenue, Nairobi', lat: -1.2841, lng: 36.8233, category: 'street' },
  { id: 'seed-westlands', name: 'Westlands', address: 'Westlands, Nairobi', lat: -1.2657, lng: 36.8075, category: 'area' },
  { id: 'seed-cbd', name: 'Nairobi CBD', address: 'Business District, Nairobi', lat: -1.2864, lng: 36.8172, category: 'area' },
  { id: 'seed-jkia', name: 'JKIA', address: 'Jomo Kenyatta International Airport, Nairobi', lat: -1.3192, lng: 36.9278, category: 'airport' },
  { id: 'seed-wilson', name: 'Wilson Airport', address: 'Wilson Airport, Nairobi', lat: -1.3217, lng: 36.8148, category: 'airport' },
  { id: 'seed-yaya', name: 'Yaya Centre', address: 'Yaya Centre, Kilimani, Nairobi', lat: -1.2929, lng: 36.7854, category: 'mall' },
  { id: 'seed-sarit', name: 'Sarit Centre', address: 'Sarit Centre, Westlands, Nairobi', lat: -1.2621, lng: 36.8028, category: 'mall' },
  { id: 'seed-village', name: 'Village Market', address: 'Village Market, Gigiri, Nairobi', lat: -1.2286, lng: 36.8045, category: 'mall' },
  { id: 'seed-karen', name: 'Karen', address: 'Karen, Nairobi', lat: -1.3350, lng: 36.7060, category: 'area' },
  { id: 'seed-nairobi-hosp', name: 'Nairobi Hospital', address: 'Nairobi Hospital, Upper Hill', lat: -1.2984, lng: 36.8170, category: 'hospital' },
];

// Common Kenyan shorthands -> canonical search text.
const ALIASES: Record<string, string> = {
  jkuat: 'Jomo Kenyatta University of Agriculture and Technology Juja',
  'jkuat gate': 'Jomo Kenyatta University of Agriculture and Technology Juja',
  trm: 'Thika Road Mall',
  'thika rd': 'Thika Road',
  'thika road mall': 'Thika Road Mall',
  'l5': 'Thika Level 5 Hospital',
  'level 5': 'Thika Level 5 Hospital',
  'level five': 'Thika Level 5 Hospital',
  'thika level 5': 'Thika Level 5 Hospital',
  cbd: 'Central Business District Nairobi',
  ananas: 'Ananas Mall Thika',
  'blue post': 'Blue Post Hotel Thika',
  'fourteen falls': 'Fourteen Falls Thika',
  '14 falls': 'Fourteen Falls Thika',
  jkia: 'Jomo Kenyatta International Airport Nairobi',
  'airport nairobi': 'Jomo Kenyatta International Airport Nairobi',
  gate: 'Main Gate',
};
const THIKA_CENTER = { lat: -1.0333, lng: 37.0693 };

@Injectable()
export class PlacesService {
  private readonly cache = new Map<string, { at: number; places: PlaceResult[] }>();

  constructor(private readonly config: ConfigService) {}

  /**
   * Destination search. Nearest-first ranking around the rider's GPS position,
   * fuzzy matching on typos, seed landmarks merged with OpenStreetMap results.
   */
  async search(query: string, lat?: number, lng?: number): Promise<PlaceResult[]> {
    const raw = query.trim();
    if (!raw) return [];
    const center = Number.isFinite(lat) && Number.isFinite(lng)
      ? { lat: lat as number, lng: lng as number }
      : THIKA_CENTER;
    const expanded = this.expand(raw);
    const cacheKey = `${expanded.toLowerCase()}|${center.lat.toFixed(2)}|${center.lng.toFixed(2)}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.at > Date.now() - 3_600_000) return cached.places;

    const local = this.rank(SEED, expanded, center);
    let remote: PlaceResult[] = [];
    if (raw.length >= 2) {
      try {
        remote = await this.nominatim(raw.length >= 3 ? raw : expanded, center);
      } catch {
        remote = [];
      }
    }
    // Keep the list local to the rider: nothing beyond ~45 km unless it is a strong exact match.
    const near = remote.filter(
      (p) => haversineKm(center.lat, center.lng, p.lat, p.lng) <= 45,
    );
    const merged = this.merge(near, local, expanded, center);
    this.cache.set(cacheKey, { at: Date.now(), places: merged });
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value as string);
    return merged;
  }

  /** Reverse geocode the rider's position for a pickup label. */
  async reverse(lat: number, lng: number): Promise<PlaceResult> {
    try {
      const base = (this.config.get<string>('places.nominatimUrl') ?? '').replace('/search', '/reverse');
      const url = new URL(base);
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('lat', String(lat));
      url.searchParams.set('lon', String(lng));
      url.searchParams.set('zoom', '18');
      url.searchParams.set('addressdetails', '1');
      url.searchParams.set('accept-language', 'en');
      const response = await fetch(url, {
        headers: { 'user-agent': this.config.get<string>('places.userAgent')!, accept: 'application/json' },
        signal: AbortSignal.timeout(4_000),
      });
      if (!response.ok) throw new Error(`nominatim_reverse_http_${response.status}`);
      const row: any = await response.json();
      const display = String(row.display_name ?? '').trim();
      if (display) {
        return {
          id: `current-${lat.toFixed(5)}-${lng.toFixed(5)}`,
          name: display.split(',')[0]?.trim() || 'Current location',
          address: display,
          lat,
          lng,
          category: 'current',
        };
      }
    } catch {
      // fall through to a coordinate label
    }
    return {
      id: `current-${lat.toFixed(5)}-${lng.toFixed(5)}`,
      name: 'Current location',
      address: `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
      lat,
      lng,
      category: 'current',
    };
  }

  // ---- helpers -------------------------------------------------------------

  private expand(query: string): string {
    const key = query.trim().toLowerCase().replace(/\s+/g, ' ');
    if (ALIASES[key]) return ALIASES[key];
    // "ananas mall, thika" -> drop noise words for the OSM query
    return query;
  }

  private rank(places: PlaceResult[], query: string, center: { lat: number; lng: number }): PlaceResult[] {
    return places
      .map((p) => ({ place: p, score: scorePlace(p, query) + proximityScore(p, center) }))
      .filter((e) => e.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((e) => e.place);
  }

  private merge(remote: PlaceResult[], local: PlaceResult[], query: string, center: { lat: number; lng: number }): PlaceResult[] {
    const seen = new Set<string>();
    const out: { place: PlaceResult; score: number }[] = [];
    const push = (place: PlaceResult, bonus: number) => {
      const nameKey = normalize(place.name).replace(/ /g, '');
      // one entry per name keeps the list readable (nearest/best scoring wins)
      if (seen.has(nameKey)) return;
      seen.add(nameKey);
      out.push({ place, score: scorePlace(place, query) + proximityScore(place, center) + bonus });
    };
    local.forEach((p, i) => push(p, Math.max(0, 25 - i * 3))); // seed landmarks get a small preference
    remote.forEach((p) => push(p, 0));
    return out.sort((a, b) => b.score - a.score).slice(0, 8).map((e) => e.place);
  }

  private async nominatim(query: string, center: { lat: number; lng: number }): Promise<PlaceResult[]> {
    const base = this.config.get<string>('places.nominatimUrl')!;
    const userAgent = this.config.get<string>('places.userAgent')!;
    const url = new URL(base);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('q', query);
    url.searchParams.set('countrycodes', 'ke');
    url.searchParams.set('limit', '10');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('dedupe', '1');
    url.searchParams.set('accept-language', 'en');
    url.searchParams.set('bounded', '0');
    // Bias (not restrict) to a box around the rider's position.
    const d = 0.18; // ~20 km
    url.searchParams.set('viewbox', `${center.lng - d},${center.lat + d},${center.lng + d},${center.lat - d}`);
    const response = await fetch(url, {
      headers: { 'user-agent': userAgent, accept: 'application/json' },
      signal: AbortSignal.timeout(4_500),
    });
    if (!response.ok) throw new Error(`nominatim_http_${response.status}`);
    const rows: any[] = await response.json();
    return rows
      .filter((r) => Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lon)))
      .map((r) => {
        const display = String(r.display_name ?? '');
        const parts = display.split(',').map((s: string) => s.trim()).filter(Boolean);
        return {
          id: `osm-${r.osm_type ?? 'node'}-${r.osm_id ?? display}`,
          name: parts[0] || 'Place',
          address: display,
          lat: Number(r.lat),
          lng: Number(r.lon),
          category: CATEGORY_BY_CLASS[String(r.category ?? r.class ?? '')] ?? String(r.class ?? 'place'),
        };
      });
  }
}

const CATEGORY_BY_CLASS: Record<string, string> = {
  amenity: 'amenity',
  shop: 'shop',
  highway: 'street',
  place: 'area',
  tourism: 'landmark',
  leisure: 'leisure',
  building: 'building',
  aeroway: 'airport',
};

/** Levenshtein distance for short typo tolerance. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array(b.length + 1).fill(0).map((_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** How well a place matches the query (0 = no match). */
function scorePlace(place: PlaceResult, query: string): number {
  const q = normalize(query);
  if (!q) return 0;
  const name = normalize(place.name);
  const address = normalize(place.address);
  const words = q.split(' ').filter(Boolean);

  if (name === q) return 120;
  if (name.startsWith(q)) return 105;
  if (words.every((w) => name.split(' ').some((p) => p.startsWith(w)))) return 95;
  if (name.includes(q)) return 85;
  if (words.every((w) => address.includes(w))) return 70;
  if (address.includes(q)) return 60;
  // fuzzy: allow one typo on words >= 4 chars
  if (q.length >= 4) {
    const d = editDistance(q, name.slice(0, q.length));
    if (d <= 1) return 50;
  }
  const fuzzyWords = words.filter((w) => w.length >= 4);
  if (fuzzyWords.length && fuzzyWords.every((w) => name.split(' ').some((p) => p.length >= 3 && editDistance(w, p) <= 1))) {
    return 45;
  }
  return 0;
}

/** Closer places score higher (max 40). */
function proximityScore(place: PlaceResult, center: { lat: number; lng: number }): number {
  const km = haversineKm(center.lat, center.lng, place.lat, place.lng);
  if (km <= 2) return 40;
  if (km <= 5) return 32;
  if (km <= 10) return 24;
  if (km <= 20) return 16;
  if (km <= 40) return 8;
  return 0;
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
