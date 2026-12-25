const MAX_ENTRIES = 50_000;
const MAX_KEY_LENGTH = 64;

/**
 * Notes repeat the same words over and over, so the analysis of a short text is kept and reused.
 * The cache starts over when full, which bounds its memory; results are shared and must not be changed.
 */
export function memoizeShortText(analyze: (text: string) => string[]): (text: string) => readonly string[] {
  const known = new Map<string, readonly string[]>();
  return (text) => {
    if (text.length > MAX_KEY_LENGTH) return analyze(text);
    let result = known.get(text);
    if (!result) {
      if (known.size >= MAX_ENTRIES) known.clear();
      result = analyze(text);
      known.set(text, result);
    }
    return result;
  };
}
