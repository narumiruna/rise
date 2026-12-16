import type { WorkerSettings } from "@narumitw/rise-contracts"
import { DownloadIcon } from "@radix-ui/react-icons"
import { Button, Flex, Heading, Text } from "@radix-ui/themes"
import { useEffect, useRef } from "react"
import { useIntl } from "react-intl"
import { compose } from "../../../worker/compose"
import source from "../../../worker/worker.mjs?raw"
import { useMessage } from "./i18n"

export type Enrollment = NonNullable<WorkerSettings["registration"]> & { pool: string }

function download(name: string, content: string) {
  const link = document.createElement("a")
  link.download = name
  link.href = URL.createObjectURL(new Blob([content], { type: "application/octet-stream" }))
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export function WorkerSetup({ enrollment, onClose }: { enrollment: Enrollment; onClose(): void }) {
  const t = useMessage()
  const intl = useIntl()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus()
  }, [])
  const env = () => `RISE_URL=${location.origin}
RISE_NAME=mac-mini
RISE_TOOLS=read,grep
RISE_CAPACITY=1
`
  return (
    <div className="worker-setup">
      <Heading as="h3" size="4" tabIndex={-1} ref={heading}>
        {t("workers.setup", { pool: enrollment.pool })}
      </Heading>
      <Text as="p" size="2">
        {t("workers.files")}
      </Text>
      <Flex gap="2" wrap="wrap">
        <Button
          type="button"
          variant="outline"
          onClick={() => download("compose.yaml", compose(source))}
        >
          <DownloadIcon aria-hidden /> compose.yaml
        </Button>
        <Button type="button" variant="outline" onClick={() => download("worker.env", env())}>
          <DownloadIcon aria-hidden /> worker.env
        </Button>
      </Flex>
      <Text as="p" size="2">
        {t("workers.secret", { time: intl.formatTime(enrollment.expiresAt) })}
      </Text>
      <Button
        type="button"
        onClick={() => {
          if (Date.now() < enrollment.expiresAt) download("registration-token", enrollment.token)
        }}
      >
        <DownloadIcon aria-hidden /> registration-token
      </Button>
      <Text as="p" size="2">
        {t("workers.start")}
      </Text>
      <code>mkdir -p workspace &amp;&amp; docker compose up -d</code>
      <Flex justify="end">
        <Button type="button" variant="outline" onClick={onClose}>
          {t("common.close")}
        </Button>
      </Flex>
    </div>
  )
}
