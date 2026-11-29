import { abortError, withTimeout } from './async';

const CATEGORIES: Record<string, string> = {
  'カフェ': 'amenity:cafe', '喫茶店': 'amenity:cafe', 'コーヒー': 'amenity:cafe',
  'コンビニ': 'shop:convenience', 'コンビニエンスストア': 'shop:convenience',
  '駅': 'railway:station', 'トイレ': 'amenity:toilets', 'お手洗い': 'amenity:toilets',
  '薬局': 'amenity:pharmacy', '飲食店': 'amenity:restaurant', 'レストラン': 'amenity:restaurant',
};

export function parseQuery(raw: string): { text: string; nearby: boolean; category: string | null; station: boolean } {
  if (/営業中|評価が高い|人気順/.test(raw)) throw new Error('営業時間・評価での絞り込みは未対応です。店名か種類を入力してください。');
  const nearby = /近く|近所|周辺/.test(raw);
  let text = raw.normalize('NFKC').trim().replace(/[。.!?！？]+$/u, '').trim()
    .replace(/^(?:近くの|近所の|周辺の)/u, '').replace(/(?:を探してください|を探して|を検索して|に行きたい|を探す|を検索)$/u, '').trim();
  if (text === 'スタバ') text = 'スターバックス';
  if (text === 'セブン') text = 'セブンイレブン';
  if (!text || text.length > 80) throw new Error('80文字以内の店名・施設名・住所を入力してください。');
  return { text, nearby, category: CATEGORIES[text] ?? null, station: /(?:駅|えき|エキ)$/u.test(text) };
}

export interface PreparedQuery extends ReturnType<typeof parseQuery> {
  candidates: string[];
  notice?: string;
}
export interface QueryConverter { prepare(raw: string, signal: AbortSignal): Promise<PreparedQuery> }

// Keep explicit spaces. For kanji input, word boundaries provide a bounded
// fallback without downloading a dictionary or enumerating possible spellings.
function spacedWords(text: string): string {
  if (typeof Intl.Segmenter === 'undefined') return text;
  const words: string[] = [];
  for (const part of new Intl.Segmenter('ja', { granularity: 'word' }).segment(text)) {
    if (!part.segment.trim()) continue;
    if (/^[都道府県市区郡町村]$/u.test(part.segment) && words.length) words[words.length - 1] += part.segment;
    else words.push(part.segment);
  }
  return words.join(' ');
}

/** Google Japanese Input CGI, NOT Google Maps/Places. No key, audio or GPS. */
export class JapaneseQueryConverter implements QueryConverter {
  private cache = new Map<string, PreparedQuery>();
  constructor(private readonly fetcher: typeof fetch = (...args) => fetch(...args)) {}

  async prepare(raw: string, signal: AbortSignal): Promise<PreparedQuery> {
    if (signal.aborted) throw abortError();
    const query = parseQuery(raw), cached = this.cache.get(query.text);
    if (cached) return { ...cached, nearby: query.nearby, candidates: [...cached.candidates] };
    let text = query.text, spaced = spacedWords(text), notice: string | undefined;
    if (!query.category && /[ぁ-ゖ]{2,}/u.test(text)) {
      const abort = new AbortController(), cancel = () => abort.abort();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const params = new URLSearchParams({ langpair: 'ja-Hira|ja', text });
        const data: unknown = await withTimeout((async () => {
          const response = await this.fetcher(`https://www.google.com/transliterate?${params}`, {
            signal: abort.signal, credentials: 'omit', referrerPolicy: 'no-referrer',
          });
          if (!response.ok) throw new Error('conversion');
          return response.json();
        })(), 4000, 'conversion timeout', signal);
        if (signal.aborted) throw abortError();
        if (!Array.isArray(data) || !data.length || data.length > 80) throw new Error('conversion shape');
        let source = '';
        const pieces = data.map((part: unknown) => {
          if (!Array.isArray(part) || typeof part[0] !== 'string' || !Array.isArray(part[1])) throw new Error('conversion shape');
          const original = part[0], candidate: unknown = part[1][0]; source += original;
          // Preserve existing kanji/Latin/numbers and short grammatical tails
          // (e.g. 焼き must not become 焼機).
          return /^[ぁ-ゖー]{2,}$/u.test(original) && typeof candidate === 'string' && candidate.length <= 120
            && !/[\r\n\x00-\x1f]/u.test(candidate) ? candidate : original;
        });
        if (source !== text) throw new Error('conversion source mismatch');
        text = pieces.join('');
        // Mixed kanji input is sometimes returned one character per phrase.
        spaced = /^[ぁ-ゖー\s]+$/u.test(query.text) ? pieces.join(' ') : spacedWords(text);
      } catch (error) {
        if (signal.aborted) throw abortError();
        notice = 'かな変換を利用できないため、入力した言葉で検索しました。';
      } finally { abort.abort(); signal.removeEventListener('abort', cancel); }
    }
    const normalized = parseQuery(text);
    const candidates = [...new Set([normalized.text, spaced.trim(), query.text])].filter(Boolean).slice(0, 2);
    const prepared: PreparedQuery = { ...normalized, nearby: query.nearby, candidates, notice };
    // Session-only: never persist search words. Failed conversion is retryable.
    if (!notice) { this.cache.set(query.text, prepared); if (this.cache.size > 20) this.cache.delete(this.cache.keys().next().value!); }
    return prepared;
  }
}
