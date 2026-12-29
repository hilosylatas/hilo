/** Such as "zh-Hans" for "zh-CN". Null if it isn't a language tag. */
function written(tag: string): string | null {
  try {
    const { language, script } = new Intl.Locale(tag).maximize();
    return `${language}-${script}`;
  } catch {
    return null;
  }
}

/**
 * The first language that has a translation, or else English. The script has to
 * match too, so that nobody gets Simplified Chinese for Traditional.
 */
export function chooseLanguage(
  preferred: string[],
  translated: string[],
): string {
  for (const tag of preferred) {
    const wanted = written(tag);
    const found = translated.find((each) => written(each) === wanted);
    if (wanted !== null && found) return found;
  }
  return "en";
}
