import { createContext, type ReactNode, useLayoutEffect, useState } from "react"
import { FormattedMessage, IntlProvider, useIntl } from "react-intl"
import { defaultLocale, initialLocale, type Locale } from "./locale"
import { type MessageId, message, messages } from "./messages"

export type { MessageId }

type Values = Record<string, string | number>
export type Notice = MessageId | { id: MessageId; values: Values }

export const SetLocale = createContext<(locale: Locale) => void>(() => {})

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState(initialLocale)
  useLayoutEffect(() => {
    document.documentElement.lang = locale
  }, [locale])
  return (
    <SetLocale value={setLocale}>
      <IntlProvider locale={locale} defaultLocale={defaultLocale} messages={messages[locale]}>
        {children}
      </IntlProvider>
    </SetLocale>
  )
}

export function useMessage() {
  const intl = useIntl()
  return (id: MessageId, values?: Values) => intl.formatMessage(message(id), values)
}

export function Message({ id, values }: { id: MessageId; values?: Record<string, ReactNode> }) {
  return <FormattedMessage {...message(id)} values={values} />
}

export function usePageTitle(id: MessageId) {
  const t = useMessage()
  const title = t(id)
  useLayoutEffect(() => {
    document.title = `${title} · Rise`
  }, [title])
}
