import { ExclamationTriangleIcon } from "@radix-ui/react-icons"
import { Button, Callout, Heading, TextField } from "@radix-ui/themes"
import garden from "./assets/sumire-garden.svg?no-inline"
import { BrandIcon } from "./brand-icon"
import "./session-screen.css"

export function SessionScreen({
  busy,
  error,
  onSignIn,
}: {
  busy: boolean
  error: string
  onSignIn(token: string): void
}) {
  return (
    <main className="session-page">
      <img className="session-garden" src={garden} alt="" />
      <section className="session-content" aria-busy={busy}>
        <header>
          <BrandIcon />
          <Heading as="h1" id="current-section-heading">
            Rise 聊天室管理
          </Heading>
        </header>
        <p id="login-hint">使用管理金鑰登入，設定 Pi Agent 與 Telegram 聊天室權限。</p>
        {error && (
          <Callout.Root role="alert" color="red">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>{error}</Callout.Text>
          </Callout.Root>
        )}
        <form
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            onSignIn(String(new FormData(event.currentTarget).get("token")).trim())
          }}
        >
          <label htmlFor="token">管理金鑰</label>
          <TextField.Root
            id="token"
            type="password"
            name="token"
            size="3"
            required
            autoComplete="current-password"
            aria-describedby="login-hint"
          />
          <Button type="submit" disabled={busy}>
            {busy ? "登入中…" : "登入"}
          </Button>
        </form>
      </section>
    </main>
  )
}
