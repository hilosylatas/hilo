import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import { createTexts, TextError, type Translation } from "../src/front/i18n.ts";
import { chooseLanguage } from "../src/front/language.ts";
import en from "../src/front/locales/en.json" with { type: "json" };
import { approvalPage, errorPage } from "../src/front/pages.ts";
import { allTranslations as all } from "./sign-in-helpers.ts";

const flatten = (texts: Translation) =>
  Object.entries(texts).flatMap(([file, entries]) =>
    Object.entries(entries).map(
      ([key, text]) => [`${file}.${key}`, text] as const,
    ),
  );
const keys = (texts: Translation) => flatten(texts).map(([key]) => key);
const placeholders = (text: string) =>
  [...text.matchAll(/{{(\w+)}}/g)].map(([, name]) => name).sort();

test("every language has the same texts as English", () => {
  assert.deepEqual(Object.keys(all).sort(), ["en", "es", "fr", "zh-Hans"]);
  const english = new Map(flatten(en));
  for (const [language, texts] of Object.entries(all)) {
    assert.deepEqual(keys(texts).sort(), keys(en).sort(), language);
    for (const [key, text] of flatten(texts)) {
      const where = `${language}: ${key}`;
      assert.notEqual(text.trim(), "", where);
      const wanted = placeholders(english.get(key) ?? "");
      assert.deepEqual(placeholders(text), wanted, where);
    }
  }
});

test("follows the glossary's punctuation", () => {
  for (const [key, text] of flatten(all.fr ?? {})) {
    assert.doesNotMatch(text, /'|[^\xa0][:;?!»]|«[^\xa0]/, key);
  }
  const mixed = /[,;:?!()]|\p{Script=Han}[a-z\d]|[a-z\d]\p{Script=Han}/iu;
  for (const [key, text] of flatten(all["zh-Hans"] ?? {})) {
    assert.doesNotMatch(text.replaceAll(/{{\w+}}/g, "x"), mixed, key);
  }
  for (const [key, text] of flatten(all.es ?? {})) {
    const count = (mark: string) => text.split(mark).length;
    assert.equal(count("¿"), count("?"), key);
    assert.equal(count("¡"), count("!"), key);
  }
});

test("each file uses only its own texts, and all of them", () => {
  const files = Object.keys(en).join("|");
  const used = globSync("src/front/*.ts").flatMap((path) => {
    const source = readFileSync(path, "utf8");
    // Any quoted key, because not all of them are given to t().
    const found = source.matchAll(
      new RegExp(`"((?:${files})\\.(?!ts")\\w+)"`, "g"),
    );
    return [...found].map(([, key = ""]) => {
      assert.equal(key.split(".")[0], basename(path, ".ts"), `${path}: ${key}`);
      return key;
    });
  });
  assert.deepEqual([...new Set(used)].sort(), keys(en).sort());
  const notes = readFileSync("src/front/locales/notes.json", "utf8");
  assert.deepEqual(keys(JSON.parse(notes)).sort(), keys(en).sort());
});

test("Claude Code keeps a name that no other agent can have", () => {
  for (const [language, texts] of Object.entries(all)) {
    // Names that start with Claude are reserved.
    assert.match(texts.oauth?.claudeCodeName ?? "", /^Claude Code/, language);
  }
});

test("chooses the first language that has a translation", () => {
  for (const [preferred, language] of [
    [["en-US", "es"], "en"],
    [["es-MX"], "es"],
    [["de-DE", "fr-CA", "en"], "fr"],
    [["zh-CN"], "zh-Hans"],
    [["zh"], "zh-Hans"],
    // Traditional, which is not the same.
    [["zh-TW", "es"], "es"],
    [["zh-Hant-US"], "en"],
    [["*", "", "not a tag", "../es", "fr"], "fr"],
    [["constructor", "__proto__"], "en"],
    [[], "en"],
  ] as const) {
    const chosen = chooseLanguage([...preferred], Object.keys(all));
    assert.equal(chosen, language, preferred.join());
  }
});

test("uses English for what is missing", () => {
  const texts = createTexts(["es"], {
    en,
    es: { pages: { approve: "Aprobar" } },
  });
  assert.equal(texts.t("pages.approve"), "Aprobar");
  assert.equal(texts.t("app.failed"), "Something went wrong.");
});

test("a problem's own message is in English, never a key", () => {
  assert.equal(new TextError("oauth.expired").message, en.oauth.expired);
  const command = "npm run x";
  const { message } = new TextError("oauth.linkExpired", { command });
  assert.match(message, /Run npm run x again/);
});

test("names are escaped once, and shown as they are", () => {
  for (const language of Object.keys(all)) {
    const texts = createTexts([language], all);
    for (const [name, escaped] of [
      ["{{host}}", "{{host}}"],
      ["$t(app.failed)", "$t(app.failed)"],
      ["$& $1", "$&#38; $1"],
      ["<b>&amp;</b>", "&#60;b&#62;&#38;amp;&#60;/b&#62;"],
    ] as const) {
      const options = { name, host: "h.example", returnsTo: "r.example" };
      const page = approvalPage(texts, { ...options, challenge: "x" });
      assert.ok(page.includes(`<strong>${escaped}</strong>`), name);
      assert.ok(page.includes("<strong>h.example</strong>"));
      // In the title and the heading.
      assert.equal(page.split(escaped).length, 4, name);
      assert.ok(errorPage(texts, name).includes(`<p>${escaped}</p>`));
    }
  }
});

test("lists a translation for someone to check", () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["test/translations.ts", ...args], {
      encoding: "utf8",
    });
  for (const language of Object.keys(all)) {
    const { status, stdout } = run(language);
    assert.equal(status, 0);
    assert.equal(stdout.trim().split("\n").length - 2, keys(en).length);
    assert.doesNotMatch(stdout, /Missing/, language);
  }
  assert.equal(run("../en").status, 2);
  assert.equal(run("xx").status, 1);
});
