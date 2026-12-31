import { CodemodeSandbox as Sandbox } from "./sandbox.js"

export { default } from "./sandbox.js"

// Pause delivery of the result, not execution of the tool. At this point
// Pi has already committed the nested call and the next one hasn't started.
export class CodemodeSandbox extends Sandbox {
  execute(request, exchange) {
    return super.execute(request, async (messages) => {
      const reply = await exchange(messages)
      const call = messages.find((m) => m.type === "call")
      if (
        (call?.id === 1 && request.data.code.includes("/* hold */")) ||
        (call?.id === 2 && request.data.code.includes("/* hold second */"))
      )
        await fetch("https://gate.test/")
      if (call?.id === 2 && request.data.code.includes("/* interrupt */"))
        throw new Error("Interrupted RPC")
      return reply
    })
  }
}
