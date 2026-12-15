import type { CodexStatus } from "@narumitw/rise-contracts"
import { Badge, Button, Code, Flex, Heading, Text } from "@radix-ui/themes"

export function CodexLogin({
  status,
  busy,
  active,
  onChange,
}: {
  status: CodexStatus
  busy: boolean
  active: boolean
  onChange(method: "POST" | "DELETE"): void
}) {
  const pending = status.state === "starting" || status.state === "pending"
  const connected = status.state === "connected"
  return (
    <section className="codex-login" aria-labelledby="codex-title">
      <Flex align="center" gap="2" wrap="wrap">
        <Heading as="h3" id="codex-title" size="3">
          ChatGPT 授權
        </Heading>
        <span role="status">
          <Badge color={connected ? "green" : "gray"}>
            {connected ? "已連線" : pending ? "等待授權" : "未連線"}
          </Badge>
        </span>
      </Flex>
      {status.state === "unavailable" ? (
        <Text as="p" size="2">
          請先在 Cloudflare Worker 設定 <Code>CODEX_ENCRYPTION_KEY</Code> Secret，使用 64
          位十六進位隨機金鑰來加密登入憑證。
        </Text>
      ) : (
        <>
          {status.state === "failed" && (
            <Text as="p" size="2" role="alert" color="red">
              授權失敗或已逾時。請確認帳號支援裝置碼登入，再重新連線。
            </Text>
          )}
          {status.state === "starting" && <progress aria-label="正在取得裝置碼" />}
          {status.state === "pending" && (
            <div role="status">
              <Text as="p" size="2">
                在 OpenAI 網站輸入此裝置碼，請勿分享或傳到 Telegram。
              </Text>
              <Code className="device-code" size="5">
                {status.code}
              </Code>
              <Text as="p" color="gray" size="2">
                請在 {new Date(status.expiresAt).toLocaleTimeString("zh-TW")}{" "}
                前完成授權，這裡會自動更新。
              </Text>
            </div>
          )}
          {!pending && (
            <Text as="p" size="2">
              {active
                ? connected
                  ? "中斷連線後，所有聊天室將暫停 AI 回覆，直到重新連線或改用其他供應商。"
                  : "目前使用 Codex，重新連線後所有聊天室會恢復使用此帳號。"
                : "選擇模型並儲存後，所有已核准的聊天室都會使用這個 ChatGPT 帳號的 Codex 額度。"}
            </Text>
          )}
          <Flex wrap="wrap" gap="2">
            {status.state === "pending" && (
              <Button asChild>
                <a
                  href="https://auth.openai.com/codex/device"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  前往 OpenAI 授權（新分頁）
                </a>
              </Button>
            )}
            <Button
              type="button"
              variant="soft"
              disabled={busy}
              color={connected ? "red" : "teal"}
              onClick={() => onChange(connected || pending ? "DELETE" : "POST")}
            >
              {connected ? "中斷連線" : pending ? "取消授權" : "使用 ChatGPT 登入"}
            </Button>
          </Flex>
        </>
      )}
    </section>
  )
}
