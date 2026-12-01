// Text the daemon and core modules return for the user, in the language configured in settings.

import i18next from 'i18next'
import { i18nOptions, type Locale } from '@shared/locale'
import en from '@shared/locales/en/main.json'
import zhCN from '@shared/locales/zh-CN/main.json'
import { setLocale as setAgentHostLocale } from '../agent-host/i18n'

// Its own instance, so the agent host's catalog, which some modules core shares code with load
// onto the global one, never replaces these.
const i18n = i18next.createInstance()

// English until the settings are read, which is also what the tests see.
void i18n.init(
  i18nOptions(
    'en',
    {
      en: { main: en },
      'zh-CN': { main: zhCN },
    },
    'main',
  ),
)

export const t = i18n.getFixedT(null, 'main')
/** The same words in English, for logs. */
export const tEnglish = i18n.getFixedT('en', 'main')

export function setLocale(locale: Locale): void {
  if (i18n.language !== locale) void i18n.changeLanguage(locale)
  // Agent host code that core or the daemon runs itself writes through the host's own instance.
  setAgentHostLocale(locale)
}

export function locale(): Locale {
  return i18n.language as Locale
}
