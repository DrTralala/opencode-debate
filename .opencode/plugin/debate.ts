import { createServer } from "../../index.ts"
import { loadEffectiveRegistry } from "../../src/participants.ts"

// Preserve the checkout bridge's manual/mini scope using the installed hooks.
export const DebatePlugin = createServer(loadEffectiveRegistry, false)

export default DebatePlugin
