import { PlusIcon, ReloadIcon, TrashIcon } from "@radix-ui/react-icons"
import { AlertDialog, Badge, Button, Flex, Heading, Text, TextField } from "@radix-ui/themes"
import { useEffect, useState } from "react"
import { useIntl } from "react-intl"
import { useMessage } from "./i18n"
import { useWorkers } from "./use-workers"
import { type Enrollment, WorkerSetup } from "./worker-setup"
import "./worker-pools.css"

function ConfirmDelete({
  target,
  label,
  title,
  description,
  busy,
  onDelete,
}: {
  target: string
  label: string
  title: string
  description: string
  busy: boolean
  onDelete(): void
}) {
  const t = useMessage()
  return (
    <AlertDialog.Root>
      <AlertDialog.Trigger>
        <Button
          type="button"
          color="red"
          variant="outline"
          disabled={busy}
          aria-describedby={target}
        >
          <TrashIcon aria-hidden />
          {label}
        </Button>
      </AlertDialog.Trigger>
      <AlertDialog.Content maxWidth="28rem" className="provider-confirm">
        <AlertDialog.Title>{title}</AlertDialog.Title>
        <AlertDialog.Description>{description}</AlertDialog.Description>
        <Flex justify="end" gap="3" mt="4" wrap="wrap">
          <AlertDialog.Cancel>
            <Button color="gray" variant="soft">
              {t("common.cancel")}
            </Button>
          </AlertDialog.Cancel>
          <AlertDialog.Action>
            <Button color="red" disabled={busy} onClick={onDelete}>
              {label}
            </Button>
          </AlertDialog.Action>
        </Flex>
      </AlertDialog.Content>
    </AlertDialog.Root>
  )
}

export default function WorkerPools({ onExpired }: { onExpired(): void }) {
  const t = useMessage()
  const intl = useIntl()
  const { settings, busy, notice, run } = useWorkers(onExpired)
  const [enrollment, setEnrollment] = useState<Enrollment>()
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    if (!enrollment) return
    const timer = window.setTimeout(() => {
      setEnrollment(undefined)
      setExpired(true)
    }, enrollment.expiresAt - Date.now())
    return () => window.clearTimeout(timer)
  }, [enrollment])

  // Schedule the next check only after a response, and cancel stale reads on mutation.
  useEffect(() => {
    if (!enrollment || busy || !settings) return
    if (!settings.pools.some(({ name }) => name === enrollment.pool)) {
      setEnrollment(undefined)
      return
    }
    const controller = new AbortController()
    const timer = window.setTimeout(() => run(undefined, controller.signal), 5000)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [busy, enrollment, run, settings])

  if (!settings) return notice
  const pools = settings.pools.length
    ? settings.pools
    : [{ name: "default", description: t("workers.first") }]
  const date = (value: number) =>
    intl.formatDate(value, { dateStyle: "medium", timeStyle: "short" })
  return (
    <div className="worker-pools">
      <section>
        <Flex align="center" justify="between" gap="2" wrap="wrap">
          <Heading as="h2" size="4" id="create-pool">
            {t("workers.create")}
          </Heading>
          <Button type="button" variant="soft" disabled={busy} onClick={() => run()}>
            <ReloadIcon aria-hidden />
            {t("workers.refresh")}
          </Button>
        </Flex>
        <Text as="p" size="2" my="2">
          {t("workers.hint")}
        </Text>
        <form
          action="/api/workers"
          method="post"
          aria-labelledby="create-pool"
          onSubmit={async (event) => {
            event.preventDefault()
            if (busy) return
            const form = event.currentTarget
            const data = new FormData(form)
            const pool = String(data.get("pool"))
            const description = String(data.get("description")).trim()
            if (await run({ action: "create", pool, description })) form.reset()
          }}
        >
          <div>
            <label htmlFor="pool-name">{t("workers.name")}</label>
            <TextField.Root
              id="pool-name"
              name="pool"
              required
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={48}
              pattern="[a-zA-Z0-9_\-]{1,48}"
              aria-describedby="pool-name-hint"
              readOnly={busy}
            />
          </div>
          <div>
            <label htmlFor="pool-description">{t("workers.description")}</label>
            <TextField.Root
              id="pool-description"
              name="description"
              maxLength={200}
              readOnly={busy}
            />
          </div>
          <Button type="submit" disabled={busy}>
            <PlusIcon aria-hidden />
            {t("workers.create")}
          </Button>
        </form>
        <Text as="p" size="2" mt="2" id="pool-name-hint">
          {t("workers.format")}
        </Text>
        <Text as="p" size="2" mt="2">
          {t("workers.grants", { page: t("nav.chats"), tools: t("tools.label") })}
        </Text>
        <div className="admin-notice">{notice}</div>
        {expired && (
          <Text as="p" role="status" color="orange" highContrast>
            {t("workers.expired")}
          </Text>
        )}
      </section>
      {pools.map(({ name, description }) => {
        const workers = settings.workers.filter((worker) => worker.pool === name)
        const empty = settings.pools.length > 0 && !workers.length
        const granted = settings.grants.some((grant) => grant.pool === name)
        return (
          <section key={name}>
            <Flex align="center" justify="between" wrap="wrap" gap="3">
              <div className="worker-info">
                <Heading as="h2" size="4" id={`pool-title-${name}`}>
                  {name}
                </Heading>
                {description && (
                  <Text as="p" size="2" mt="1">
                    {description}
                  </Text>
                )}
              </div>
              {empty && !granted && (
                <ConfirmDelete
                  target={`pool-title-${name}`}
                  label={t("workers.deletePool")}
                  title={t("workers.deletePoolTitle", { name })}
                  description={t("workers.deletePoolHint")}
                  busy={busy}
                  onDelete={() => run({ action: "deletePool", pool: name })}
                />
              )}
              <Button
                type="button"
                aria-describedby={`pool-title-${name}`}
                disabled={busy || !!enrollment}
                onClick={async () => {
                  setExpired(false)
                  const result = await run({ action: "enroll", pool: name })
                  if (result?.registration) setEnrollment({ ...result.registration, pool: name })
                }}
              >
                <PlusIcon aria-hidden />
                {t("workers.add")}
              </Button>
            </Flex>
            {enrollment?.pool === name && (
              <WorkerSetup enrollment={enrollment} onClose={() => setEnrollment(undefined)} />
            )}
            {empty && (
              <Text as="p" size="2" mt="3">
                {t("workers.empty")}{" "}
                {granted && t("workers.removeGrants", { page: t("nav.chats") })}
              </Text>
            )}
            {workers.map((worker) => (
              <div key={worker.id} className="worker-row">
                <div className="worker-info">
                  <Flex gap="2" align="center" wrap="wrap">
                    <strong id={`worker-name-${worker.id}`}>{worker.name || worker.id}</strong>
                    <Badge color={worker.online ? "green" : "gray"}>
                      {t(worker.online ? "workers.online" : "workers.offline")}
                    </Badge>
                    {worker.name && <Text size="2">{worker.id}</Text>}
                  </Flex>
                  <Text as="p" size="2" mt="1">
                    {worker.lastSeen === null ? (
                      t("workers.never")
                    ) : (
                      <>
                        {t("workers.load", { active: worker.active, capacity: worker.capacity })}
                        {" · "}
                        {t("tools.label")}: {worker.tools.join(", ") || t("common.disabled")}
                        {" · "}
                        {t("workers.lastSeen", { time: date(worker.lastSeen) })}
                      </>
                    )}
                  </Text>
                </div>
                <ConfirmDelete
                  target={`worker-name-${worker.id}`}
                  label={t("workers.deleteWorker")}
                  title={t("workers.revokeTitle", { name: worker.name || worker.id })}
                  description={t("workers.revokeHint", { id: worker.id })}
                  busy={busy}
                  onDelete={() => run({ action: "revoke", id: worker.id })}
                />
              </div>
            ))}
          </section>
        )
      })}
      <section>
        <Heading as="h2" size="4">
          {t("workers.jobs")}
        </Heading>
        {!settings.jobs.length && (
          <Text as="p" size="2" mt="2">
            {t("workers.noJobs")}
          </Text>
        )}
        {settings.jobs.map((job) => (
          <div key={job.id} className="worker-row">
            <div className="worker-info">
              <strong>
                {job.pool} · {job.tool}
              </strong>
              <Text as="p" size="2" mt="1">
                {date(job.createdAt)} · {t("chats.id")}: {job.chatId}
                {job.workerId && ` · ${job.workerId}`}
              </Text>
            </div>
            <Badge
              size="2"
              color={
                job.status === "succeeded" ? "green" : job.status === "running" ? "blue" : "gray"
              }
            >
              {t(`jobs.${job.status}`)}
            </Badge>
          </div>
        ))}
      </section>
    </div>
  )
}
