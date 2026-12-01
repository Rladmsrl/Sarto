// Types every `t()` call against the English catalog. Add a namespace here when you add its files.

import 'i18next'
import type host from './locales/en/host.json'
import type hosts from './locales/en/hosts.json'
import type main from './locales/en/main.json'
import type settings from './locales/en/settings.json'
import type usage from './locales/en/usage.json'

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'host'
    returnNull: false
    resources: {
      host: typeof host
      hosts: typeof hosts
      main: typeof main
      settings: typeof settings
      usage: typeof usage
    }
  }
}
