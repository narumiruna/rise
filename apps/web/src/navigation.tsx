import { ChatBubbleIcon, CubeIcon, ExitIcon, HamburgerMenuIcon } from "@radix-ui/react-icons"
import { Button, Text } from "@radix-ui/themes"
import { useEffect, useRef, useState } from "react"
import { BrandIcon } from "./brand-icon"
import { ShieldIcon } from "./security-icons"

export const securityPage = { id: "Security", title: "安全設定", icon: ShieldIcon } as const

const pages = [
  { id: "Chats", title: "聊天管理", icon: ChatBubbleIcon },
  { id: "Model Providers", title: "模型設定", icon: CubeIcon },
  securityPage,
] as const

type Page = (typeof pages)[number]

function pageUrl(page: Page) {
  return `?${new URLSearchParams({ section: page.id })}`
}

function readPage() {
  const section = new URLSearchParams(window.location.search).get("section")
  return pages.find((page) => page.id === section) ?? pages[0]
}

export function usePage() {
  const [page, setPage] = useState<Page>(readPage)
  useEffect(() => {
    const backOrForward = () => setPage(readPage())
    window.addEventListener("popstate", backOrForward)
    return () => window.removeEventListener("popstate", backOrForward)
  }, [])
  return {
    page,
    setPage(next: Page) {
      window.history.pushState(null, "", pageUrl(next))
      setPage(next)
    },
  }
}

export function SideNavigation({
  page,
  setPage,
  busy,
  onSignOut,
}: {
  page: Page
  setPage(page: Page): void
  busy: boolean
  onSignOut(): void
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    document.title = `${page.title} · Rise`
    setOpen(false)
    document.getElementById("page-heading")?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
    return () => {
      document.title = "聊天室管理 · Rise"
    }
  }, [page])

  return (
    <aside className="sidebar" aria-label="管理導覽">
      <Button
        className="mobile-menu"
        variant="ghost"
        aria-label="管理選單"
        ref={trigger}
        aria-controls="section-navigation"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <HamburgerMenuIcon aria-hidden />
      </Button>
      <div className="sidebar-brand">
        <BrandIcon />
        <div>
          <Text as="div" weight="bold" size="5">
            Rise
          </Text>
          <Text className="brand-caption" color="gray" size="2">
            管理介面
          </Text>
        </div>
      </div>
      <nav
        id="section-navigation"
        aria-label="管理區段"
        data-open={open}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            setOpen(false)
            trigger.current?.focus()
          }
        }}
      >
        {pages.map((item) => (
          <a
            key={item.id}
            href={pageUrl(item)}
            aria-current={page === item ? "page" : undefined}
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return
              event.preventDefault()
              setOpen(false)
              if (page === item) {
                trigger.current?.focus()
                return
              }
              setPage(item)
            }}
          >
            <item.icon aria-hidden />
            {item.title}
          </a>
        ))}
      </nav>
      <div className="sidebar-garden" aria-hidden="true" />
      <Button
        className="sign-out"
        type="button"
        variant="ghost"
        disabled={busy}
        onClick={onSignOut}
      >
        <ExitIcon aria-hidden /> 登出
      </Button>
    </aside>
  )
}
