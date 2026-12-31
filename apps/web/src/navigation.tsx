import {
  ChatBubbleIcon,
  CubeIcon,
  ExitIcon,
  HamburgerMenuIcon,
  Link2Icon,
} from "@radix-ui/react-icons"
import { Button, Text } from "@radix-ui/themes"
import { useEffect, useRef, useState } from "react"
import { BrandIcon } from "./brand-icon"
import { GitIcon } from "./git-icon"
import { useMessage, usePageTitle } from "./i18n"
import { LanguageSelect } from "./i18n/language-select"
import { ShieldIcon } from "./security-icons"

export const securityPage = { id: "Security", titleId: "nav.security", icon: ShieldIcon } as const

const pages = [
  { id: "Chats", titleId: "nav.chats", icon: ChatBubbleIcon },
  { id: "Model Providers", titleId: "nav.models", icon: CubeIcon },
  { id: "MCP Servers", titleId: "nav.mcp", icon: Link2Icon },
  { id: "Git Settings", titleId: "nav.git", icon: GitIcon },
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
  const t = useMessage()
  usePageTitle(page.titleId)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset navigation only on page changes, not language changes.
  useEffect(() => {
    setOpen(false)
    document.getElementById("page-heading")?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }, [page])

  return (
    <aside className="sidebar" aria-label={t("nav.admin")}>
      <Button
        className="mobile-menu"
        variant="ghost"
        aria-label={t("nav.menu")}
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
            {t("nav.caption")}
          </Text>
        </div>
      </div>
      <nav
        id="section-navigation"
        aria-label={t("nav.sections")}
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
            {t(item.titleId)}
          </a>
        ))}
        <LanguageSelect />
      </nav>
      <div className="sidebar-garden" aria-hidden="true" />
      <Button
        className="sign-out"
        type="button"
        variant="ghost"
        disabled={busy}
        onClick={onSignOut}
      >
        <ExitIcon aria-hidden /> {t("nav.signOut")}
      </Button>
    </aside>
  )
}
