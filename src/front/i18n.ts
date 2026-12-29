import { createInstance } from "i18next";
import { chooseLanguage } from "./language.ts";
import en from "./locales/en.json" with { type: "json" };
import es from "./locales/es.json" with { type: "json" };
import fr from "./locales/fr.json" with { type: "json" };
import zhHans from "./locales/zh-Hans.json" with { type: "json" };

// What the sign-in pages say, in the user's language. Everything for agents,
// and the log, stays in English. Each key starts with the name of the file that
// uses it.

/**
 * The languages that the pages use. Add one only once a fluent speaker has
 * checked it, because a mistake could lead someone to approve an attacker's
 * connection.
 */
const TRANSLATIONS: Translations = { en, es, fr, "zh-Hans": zhHans };

export type Translation = Record<string, Record<string, string>>;
export type Translations = { en: typeof en } & Record<string, Translation>;
export type Key = {
  [File in keyof typeof en]: `${File}.${keyof (typeof en)[File] & string}`;
}[keyof typeof en];
type Values = Record<string, string>;

export interface Texts {
  language: string;
  /** Plain text, not HTML. */
  t: (key: Key, values?: Values) => string;
  /**
   * The same in parts, so that a value can be an element of its own. The values
   * go in only after the translation was taken apart, so nothing in them can
   * pass for a part of it.
   */
  sentence: (key: Key, values?: Values) => { text: string; value?: string }[];
}

const PLACEHOLDER = /\{\{(\w+)\}\}/;

/** English if none of the languages has a translation. */
export function createTexts(
  /** The preferred one first. */
  preferred: string[],
  /** For tests. */
  translations = TRANSLATIONS,
): Texts {
  const language = chooseLanguage(preferred, Object.keys(translations));
  const i18n = createInstance();
  // The default writes to the console.
  i18n.use({ type: "logger", log() {}, warn() {}, error() {} });
  // It has everything it needs, so this is done when it returns.
  void i18n.init({
    lng: language,
    fallbackLng: "en",
    resources: Object.fromEntries(
      Object.entries(translations).map(([name, texts]) => [
        name,
        { translation: texts },
      ]),
    ),
    initAsync: false,
    nsSeparator: false,
  });
  const sentence: Texts["sentence"] = (key, values = {}) =>
    `${i18n.t(key, { skipInterpolation: true })}`
      .split(PLACEHOLDER)
      .map((part, index) => {
        if (index % 2 === 0) return { text: part };
        const text = values[part];
        if (text === undefined) throw new Error(`No ${part} for ${key}`);
        return { text, value: part };
      });
  const t: Texts["t"] = (key, values) =>
    sentence(key, values)
      .map(({ text }) => text)
      .join("");
  return { language, t, sentence };
}

const english = createTexts(["en"]);

/**
 * A problem to tell the user about in their language. Its message is the same
 * in English, for everything else.
 */
export class TextError extends Error {
  readonly key: Key;
  readonly values: Values;

  constructor(key: Key, values: Values = {}) {
    super(english.t(key, values));
    this.key = key;
    this.values = values;
  }
}
