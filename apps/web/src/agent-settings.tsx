import type {
  AgentModel,
  AgentPolicy,
  AgentProvider,
  AgentSettings,
  ProviderAction,
} from "@narumitw/rise-contracts"
import { ChevronRightIcon, LayersIcon } from "@radix-ui/react-icons"
import { Dialog } from "@radix-ui/themes"
import { type ReactNode, useEffect, useState } from "react"
import type { CustomDraft } from "./custom-provider"
import { type Notice, useMessage } from "./i18n"
import { ModelPolicy, sameModel } from "./model-policy"
import { ProviderIcon } from "./provider-icon"
import { ProviderManager } from "./provider-manager"
import "./agent-settings.css"

export type ProviderActions = {
  busy: boolean
  onProvider(action: ProviderAction, message?: Notice): Promise<boolean>
  onCheck(provider: AgentProvider): void
  onDiscover(provider: AgentProvider, receive: (modelIds: string[]) => void): void
}

function sameList(a: AgentModel[], b: AgentModel[]) {
  return a.length === b.length && a.every((item, i) => sameModel(item, b[i]))
}

export function AgentSettingsForm({
  settings,
  active,
  notice,
  onSave,
  ...actions
}: ProviderActions & {
  settings: AgentSettings
  active: boolean
  notice: ReactNode
  onSave(policy: AgentPolicy): Promise<boolean>
}) {
  const t = useMessage()
  const { providers, current, allowed, thinkingLevel, login } = settings
  const [drafts, setDrafts] = useState(new Map<string, CustomDraft>())
  const [draft, setDraft] = useState<AgentPolicy>()
  const [editing, setEditing] = useState<AgentModel[]>()
  const policy = draft ?? { allowed, current, thinkingLevel }
  const dirty =
    !sameModel(policy.current, current) ||
    policy.thinkingLevel !== thinkingLevel ||
    !sameList(policy.allowed, allowed)
  const changedList = editing && !sameList(editing, policy.allowed)
  const pending = dirty || drafts.size > 0 || changedList
  useEffect(() => {
    if (!pending) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [pending])

  const connected = providers
    .filter((p) => p.source && !p.unavailable)
    .sort((a, b) => Number(b.id === current.provider) - Number(a.id === current.provider))
  const available = policy.allowed.filter((m) =>
    connected.some((p) => p.id === m.provider && p.models.some((model) => model.id === m.modelId)),
  )
  return (
    <div className="agent-settings">
      {!editing && notice}
      <ModelPolicy
        settings={settings}
        policy={policy}
        dirty={dirty}
        active={active}
        busy={actions.busy}
        onChange={setDraft}
        onSave={async () => {
          if (await onSave(policy)) setDraft(undefined)
        }}
      />
      <Dialog.Root
        open={active && !!editing}
        onOpenChange={(open) => setEditing(open ? policy.allowed : undefined)}
      >
        <Dialog.Trigger>
          <button type="button" className="manage-providers" disabled={actions.busy}>
            <span className="layers-icon">
              <LayersIcon aria-hidden />
            </span>
            <span className="provider-counts">
              <strong>{t("providers.title")}</strong>
              <span>
                {t("models.providerCounts", {
                  providers: connected.length,
                  models: available.length,
                })}
              </span>
              {login && login.state !== "failed" && (
                <span>{t("models.finishAuthorization", { provider: login.provider })}</span>
              )}
              {drafts.size > 0 && <span>{t("models.unsavedDrafts")}</span>}
            </span>
            <span className="provider-icons">
              {connected.slice(0, 3).map((p) => (
                <ProviderIcon key={p.id} id={p.id} />
              ))}
            </span>
            <ChevronRightIcon aria-hidden />
          </button>
        </Dialog.Trigger>
        <Dialog.Content
          className="provider-manager"
          maxWidth="32rem"
          aria-busy={actions.busy}
          onEscapeKeyDown={(event) => {
            if (document.querySelector('#catalog-model[aria-expanded="true"]'))
              event.preventDefault()
          }}
        >
          <ProviderManager
            settings={settings}
            policy={{ ...policy, allowed: editing ?? policy.allowed }}
            drafts={drafts}
            notice={notice}
            onEdit={(id, value) => {
              setDrafts((previous) => {
                const next = new Map(previous)
                if (value) next.set(id, value)
                else next.delete(id)
                return next
              })
            }}
            onListChange={setEditing}
            onDone={() => {
              if (changedList) setDraft({ ...policy, allowed: editing })
              setEditing(undefined)
            }}
            {...actions}
          />
        </Dialog.Content>
      </Dialog.Root>
    </div>
  )
}
