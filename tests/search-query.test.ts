import { afterEach, expect, it, vi } from 'vitest';
import { JapaneseQueryConverter } from '../src/search-query';
const signal = () => new AbortController().signal;
afterEach(() => vi.useRealTimers());

it.each([
  ['かわさきえき', [['かわさきえき', ['川崎駅']]], '川崎駅', 'かわさきえき'],
  ['らぞーなかわさき', [['らぞーな', ['ラゾーナ']], ['かわさき', ['川崎']]], 'ラゾーナ川崎', 'ラゾーナ 川崎'],
  ['かわさきしやくしょ', [['かわさきしやくしょ', ['川崎市役所']]], '川崎市役所', 'かわさきしやくしょ'],
  ['かわさきくえきまえほんちょう', [['かわさきく', ['川崎区']], ['えきまえほんちょう', ['駅前本町']]], '川崎区駅前本町', '川崎区 駅前本町'],
])('converts general Japanese search input %s with at most one fallback', async (input, body, text, fallback) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body)));
  const value = await new JapaneseQueryConverter(fetcher).prepare(input, signal());
  expect(value.text).toBe(text); expect(value.candidates).toEqual([text, fallback]);
  const url = new URL(String(fetcher.mock.calls[0][0]));
  expect(url.hostname).toBe('www.google.com'); expect(url.searchParams.get('text')).toBe(input);
  expect([...url.searchParams.keys()]).toEqual(['langpair', 'text']);
  expect(fetcher.mock.calls[0][1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('preserves explicit kanji, ASCII, numbers and short grammatical tails', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify([
    ['かわさき', ['川崎']], ['焼', ['焼']], ['き', ['機']], [' ABC123', ['不正な変換']],
  ])));
  expect((await new JapaneseQueryConverter(fetcher).prepare('かわさき焼き ABC123', signal())).text).toBe('川崎焼き ABC123');
});

it('does not contact conversion for categories or already written kanji; keeps nearby intent cached', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const converter = new JapaneseQueryConverter(fetcher);
  expect((await converter.prepare('近くのカフェ', signal())).category).toBe('amenity:cafe');
  expect((await converter.prepare('カフェ', signal())).nearby).toBe(false);
  expect((await converter.prepare('川崎区駅前本町', signal())).candidates).toHaveLength(2);
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([{ body: [] }, { body: [['別の入力', ['川崎駅']]] }, { body: [['かわさきえき', ['\n川崎駅']]] }])('rejects a malformed or unsafe conversion without losing the original: %j', async ({ body }) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body)));
  const value = await new JapaneseQueryConverter(fetcher).prepare('かわさきえき', signal());
  expect(value.text).toBe('かわさきえき');
  // Unsafe candidate content is ignored; structural failures report the fallback.
  expect(value.candidates.join('')).not.toContain('\n');
});

it('bounds a stalled response body at four seconds, aborts it and permits retry', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue({ ok: true, json: () => new Promise(() => undefined) } as unknown as Response);
  const converter = new JapaneseQueryConverter(fetcher);
  const pending = converter.prepare('かわさきえき', signal());
  await vi.advanceTimersByTimeAsync(4000);
  expect((await pending).notice).toContain('利用できない');
  expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  fetcher.mockResolvedValueOnce(new Response(JSON.stringify([['かわさきえき', ['川崎駅']]])));
  expect((await converter.prepare('かわさきえき', signal())).text).toBe('川崎駅');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('cancels rather than submitting a fallback after user cancellation', async () => {
  const abort = new AbortController();
  const converter = new JapaneseQueryConverter(vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => undefined)));
  const pending = expect(converter.prepare('かわさきえき', abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  abort.abort(); await pending;
});
