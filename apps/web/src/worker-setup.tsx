import type { WorkerSettings } from "@narumitw/rise-contracts"
import { CheckIcon, CopyIcon, DownloadIcon } from "@radix-ui/react-icons"
import { Button, Flex, Heading, Text } from "@radix-ui/themes"
import { useEffect, useId, useRef, useState } from "react"
import { useIntl } from "react-intl"
import { compose } from "../../../worker/compose"
import { workerEnv } from "../../../worker/environment"
import { useMessage } from "./i18n"

type WorkerMode = "local" | "docker"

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
  const group = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const [mode, setMode] = useState<WorkerMode>("local")
  useEffect(() => {
    heading.current?.focus()
  }, [])

  return (
    <div className="worker-setup">
      <Heading as="h3" size="4" tabIndex={-1} ref={heading}>
        {t("workers.setup", { pool: enrollment.pool })}
      </Heading>
      <fieldset className="worker-mode">
        <legend>{t("workers.mode")}</legend>
        <Flex gapX="4" wrap="wrap">
          <label>
            <input
              type="radio"
              name={group}
              checked={mode === "local"}
              onChange={() => setMode("local")}
            />
            {t("workers.local")}
          </label>
          <label>
            <input
              type="radio"
              name={group}
              checked={mode === "docker"}
              onChange={() => setMode("docker")}
            />
            Docker Compose
          </label>
        </Flex>
      </fieldset>
      <SetupFiles key={mode} mode={mode} enrollment={enrollment} />
      <Flex justify="end">
        <Button type="button" variant="outline" onClick={onClose}>
          {t("common.close")}
        </Button>
      </Flex>
    </div>
  )
}

function SetupFiles({ mode, enrollment }: { mode: WorkerMode; enrollment: Enrollment }) {
  const t = useMessage()
  const intl = useIntl()
  const docker = mode === "docker"
  const envFile = { "worker.env": () => workerEnv(location.origin) }
  const [result, setResult] = useState<{ file: string; copied: boolean }>()
  useEffect(() => {
    if (!result) return
    const timer = window.setTimeout(() => setResult(undefined), 4000)
    return () => window.clearTimeout(timer)
  }, [result])

  async function copy(file: string, content: string) {
    setResult(undefined)
    try {
      await navigator.clipboard.writeText(content)
      setResult({ file, copied: true })
    } catch {
      setResult({ file, copied: false })
    }
  }

  function fileGroup(
    files: Record<string, () => string | undefined>,
    variant: "outline" | "solid",
  ) {
    return (
      <Flex gap="3" wrap="wrap" align="center">
        {Object.entries(files).map(([file, getContent]) => {
          function run(action: typeof download) {
            const content = getContent()
            if (content !== undefined) action(file, content)
          }
          return (
            <Flex key={file} className="worker-file" gap="1" wrap="wrap">
              <Button
                type="button"
                variant={variant}
                aria-label={t("workers.downloadFile", { file })}
                onClick={() => run(download)}
              >
                <DownloadIcon aria-hidden /> {file}
              </Button>
              <Button
                type="button"
                variant="soft"
                aria-label={t("workers.copyFile", { file })}
                onClick={() => run(copy)}
              >
                {result?.file === file && result.copied ? (
                  <CheckIcon aria-hidden />
                ) : (
                  <CopyIcon aria-hidden />
                )}
                {t("workers.copy")}
              </Button>
            </Flex>
          )
        })}
        <Text role="status" size="2" color={result?.copied ? "green" : "red"} highContrast>
          {result &&
            Object.hasOwn(files, result.file) &&
            t(result.copied ? "workers.copied" : "workers.copyFailed", { file: result.file })}
        </Text>
      </Flex>
    )
  }

  return (
    <>
      <Text as="p" size="2">
        {t(docker ? "workers.files" : "workers.workerdFiles")}
      </Text>
      {fileGroup(docker ? { "compose.yaml": compose, ...envFile } : envFile, "outline")}
      <Text as="p" size="2">
        {t("workers.secret", { time: intl.formatTime(enrollment.expiresAt) })}
      </Text>
      {fileGroup(
        {
          "registration-token": () =>
            Date.now() < enrollment.expiresAt ? enrollment.token : undefined,
        },
        "solid",
      )}
      <Text as="p" size="2">
        {t(docker ? "workers.start" : "workers.workerdStart")}
      </Text>
      <code>
        {docker ? "docker compose up -d" : 'npm run worker:computer -- "$HOME/rise-computer"'}
      </code>
    </>
  )
}
