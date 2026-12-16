export const languages = { en: "English", "zh-TW": "繁體中文", ja: "日本語" }
export type Locale = keyof typeof languages
export const defaultLocale = "zh-TW"
const preference = "rise.locale"

export function isLocale(value: string | null): value is Locale {
  return value !== null && Object.hasOwn(languages, value)
}

export function initialLocale(browser = window): Locale {
  try {
    const saved = browser.localStorage.getItem(preference)
    if (isLocale(saved)) return saved
  } catch {
    // Browsers can block even reading localStorage.
  }

  const { languages: preferred, language } = browser.navigator
  for (const tag of preferred.length ? preferred : [language]) {
    try {
      const { language } = new Intl.Locale(tag)
      if (language === "zh") return "zh-TW"
      if (isLocale(language)) return language
    } catch {
      // Skip malformed tags without ignoring the remaining preferences.
    }
  }
  return defaultLocale
}

export function rememberLocale(locale: Locale, browser = window) {
  try {
    browser.localStorage.setItem(preference, locale)
  } catch {
    // The current page can still use the selected language.
  }
}
