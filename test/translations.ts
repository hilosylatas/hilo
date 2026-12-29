// Lists the texts in a language for a fluent speaker to check, as Markdown:
//   npm run translations -- es
import { readFileSync } from "node:fs";
import type { Translation } from "../src/front/i18n.ts";
import en from "../src/front/locales/en.json" with { type: "json" };
import notes from "../src/front/locales/notes.json" with { type: "json" };

const cell = (text: string) => text.replaceAll("|", "\\|");

const [language, ...rest] = process.argv.slice(2);
if (!language || !/^[a-zA-Z-]+$/.test(language) || rest.length > 0) {
  console.error("Usage: npm run translations -- <language, such as es>");
  process.exit(2);
}

let translated: Translation;
try {
  const path = `../src/front/locales/${language}.json`;
  translated = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
} catch {
  console.error(`There is no translation that can be read for ${language}.`);
  process.exit(1);
}

console.log("| Key | Where it appears | English | Translation |");
console.log("| --- | --- | --- | --- |");
for (const [file, english] of Object.entries(en as Translation)) {
  for (const [key, source] of Object.entries(english)) {
    const note = (notes as Translation)[file]?.[key] ?? "";
    const text = translated[file]?.[key] ?? "**Missing**";
    const row = [`${file}.${key}`, note, source, text];
    console.log(`| ${row.map(cell).join(" | ")} |`);
  }
}
