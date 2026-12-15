if (process.env.NODE_ENV !== 'production') {
  const dotenv = await import('dotenv')
  dotenv.config()
}

import Redis from "ioredis";

import { BufferJSON, initAuthCreds, proto } from "baileys";


const redisurl = process.env.REDIS_URL + process.env.DB_REDIS_LEVEL
if (!redisurl) {
  throw new Error("REDIS_URL is missing")
}

const redis = new Redis(redisurl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  retryStrategy(times) {
    return Math.min(times * 100, 3000);
  }
});

export function getRedisClient() {
  return redis
}

redis.on("connect", () => {
  console.log("[Redis] connected");
});

redis.on("error", (err) => {
  console.error("[Redis] error:", err.message);
});

const kCreds = (sid) => `wa:${sid}:creds`
const kKey = (sid, type, id) => `wa:${sid}:keys:${type}:${id}`

function scanPattern(prefix) {
  return prefix.replace(/[\\*?\[\]]/g, "\\$&") + "*"
}

export async function useRedisAuthState(sessionId) {
    //loads creds
    const credsRaw = await redis.get(kCreds(sessionId))
    const creds = credsRaw ? JSON.parse(credsRaw, BufferJSON.reviver) : null

    //key adapter
    const keys = {
        async *listIds(type) {
            const prefix = kKey(sessionId, type, "")
            const stream = redis.scanStream({ match: scanPattern(prefix), count: 500 })
            for await (const batch of stream) {
                for (const key of batch) yield key.slice(prefix.length)
            }
        },
        get: async (type, ids) => {
            const pipeline = redis.pipeline()
            for (const id of ids) pipeline.get(kKey(sessionId, type, id))
            const results = await pipeline.exec()

            const out = {}
            ids.forEach((id, idx) => {
                const [error, raw] = results[idx]
                if (error) throw error
                if (raw == null) return
                const value = JSON.parse(raw, BufferJSON.reviver)
                out[id] = type === "app-state-sync-key"
                    ? proto.Message.AppStateSyncKeyData.fromObject(value)
                    : value
            });
            return out
        },
        set: async (data) => {
            const pipeline = redis.multi()
            for(const type in data){
                for(const id in data[type]){
                    const value = data[type][id]
                    const key = kKey(sessionId, type, id)
                    if(value) pipeline.set(key, JSON.stringify(value, BufferJSON.replacer))
                        else pipeline.del(key)
                }
            }
            const results = await pipeline.exec()
            for (const [error] of results) if (error) throw error
        }
    }

    //state shape baileys expected
    const state = {
        creds: creds || initAuthCreds(),
        keys
    }

    //save creds
    const saveCreds = async () => {
        await redis.set(kCreds(sessionId), JSON.stringify(state.creds, BufferJSON.replacer))
    }

    return {state, saveCreds, redis}

}

export async function deleteRedisSession(sessionId) {
  const pattern = scanPattern(`wa:${sessionId}:keys:`)
  let cursor = '0'

  do {
    const [nextCursor, keys] = await redis.scan(
      cursor, 'MATCH', pattern, 'COUNT', 500
    )
    cursor = nextCursor

    for (let offset = 0; offset < keys.length; offset += 500) {
      await redis.del(...keys.slice(offset, offset + 500))
    }
  } while (cursor !== '0')

  await redis.del(kCreds(sessionId))
}