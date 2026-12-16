import { TextField } from "@radix-ui/themes"
import { useMessage } from "./i18n"

export function TokenField({ busy, hint }: { busy: boolean; hint: string }) {
  const t = useMessage()
  return (
    <div className="token-field">
      <div>
        <label htmlFor="token">{t("auth.token")}</label> (ADMIN_TOKEN)
      </div>
      <TextField.Root
        id="token"
        type="password"
        name="token"
        size="3"
        required
        readOnly={busy}
        autoComplete="current-password"
        aria-describedby={hint}
      />
    </div>
  )
}

export function takeToken(form: HTMLFormElement) {
  const token = String(new FormData(form).get("token")).trim()
  form.reset()
  return token
}
