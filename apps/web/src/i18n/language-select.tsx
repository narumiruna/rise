import { use, useId } from "react"
import { useIntl } from "react-intl"
import { SetLocale, useMessage } from "./index"
import { isLocale, languages, rememberLocale } from "./locale"

export function LanguageSelect() {
  const id = useId()
  const t = useMessage()
  const { locale } = useIntl()
  const setLocale = use(SetLocale)
  return (
    <div className="language-select">
      <label htmlFor={id}>{t("common.language")}</label>
      <select
        id={id}
        value={locale}
        onChange={(event) => {
          const next = event.target.value
          if (!isLocale(next)) return
          setLocale(next)
          rememberLocale(next)
        }}
      >
        {Object.entries(languages).map(([code, name]) => (
          <option key={code} lang={code} value={code}>
            {name}
          </option>
        ))}
      </select>
    </div>
  )
}
