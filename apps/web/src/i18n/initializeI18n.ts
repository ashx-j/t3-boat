import { initializeGT } from "gt-react";

import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

interface Catalog {
  readonly default: Readonly<Record<string, unknown>>;
}

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  const [boat, main]: [Catalog, Catalog] = await loadOptionalChunk(() =>
    Promise.all([
      import(`./translations/boat.${locale}.json`),
      import(`./translations/${locale}.json`),
    ]),
  );
  return { ...boat.default, ...main.default };
}

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations,
});
