import { migrateAuthState, useMultiFileAuthState } from 'baileys'
import { getRedisClient, useRedisAuthState } from '../middleware/redis-auth.js'

const sessionId = process.argv[2] || 'main'
const authDirectory = process.argv[3] || './baileys_auth'

async function main() {
  const { state: from } = await useMultiFileAuthState(authDirectory)
  if (!from.creds.registered && !(from.creds.account && from.creds.me?.id)) {
    throw new Error('The source session has not completed pairing.')
  }

  const { state: to, saveCreds } = await useRedisAuthState(sessionId)
  if (to.creds.me?.id || to.creds.registered) {
    throw new Error('Redis already contains a session. Choose an empty session ID.')
  }

  // Copy and verify every Baileys key type before activating the credentials.
  const result = await migrateAuthState({ from, to, skipExisting: false })
  if (!result.verified || result.warnings.length) {
    throw new Error('Auth key verification failed. Check the source and destination before retrying.')
  }
  await saveCreds()
  console.log('Imported WhatsApp session', sessionId, result.counts)
}

try {
  await main()
} catch (error) {
  console.error('Import failed:', error.message)
  process.exitCode = 1
} finally {
  getRedisClient().disconnect()
}
