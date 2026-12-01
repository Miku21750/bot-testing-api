if (process.env.NODE_ENV !== 'production') {
  const dotenv = await import('dotenv')
  dotenv.config()
}

import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"
import P from "pino"
import axios from "axios"
import QRCode from "qrcode"

import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  downloadContentFromMessage,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
  proto
} from "baileys" 
import { extractMediaInfo } from "./helpers/wa-media-helpers.js"
import { useRedisAuthState, deleteRedisSession } from "./middleware/redis-auth.js"
import { downloadMessageMediaBuffer, storeMediaMessage } from "./helpers/media-store.js"
import { detachAllListeners, hardCloseSocket, onSockEvent } from "./wa-connection.js"
import {
  getMessageContent,
  getOldestStoredMessage,
  persistHistoryPayload,
  persistMessages,
} from "./helpers/history-store.js"


const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const mediaStore = new Map()    

import pino from "pino"
// import { buildLottieSticker } from "./helpers/lottie-builder.js"

function getWebhookUrls() {
  const isProd = process.env.NODE_ENV === 'production'
  const raw = (isProd ? process.env.N8N_WEBHOOK_URLS_PROD : process.env.N8N_WEBHOOK_URLS_DEV) || ''
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
}


export function rememberMediaMessage(perid){
    const id = perid.key?.id
    if(!id) return
    mediaStore.set(id, perid)

    setTimeout(()=> mediaStore.delete(id), 10*60*1000)
}

export function getMediaMessage(id){
    return mediaStore.get(id)
}

function ensureDir(p) {
    if(!fs.existsSync(p)) fs.mkdirSync(p, {recursive: true})
}

function guessExt(mimetype, kind) {
    if(!mimetype){
        if (kind === 'image') return '.jpg'
        if (kind === 'video') return '.mp4'
        if (kind === 'audio') return '.ogg'
        if (kind === 'sticker') return '.webp'
        return ''
    }
    if (mimetype.includes('jpeg')) return '.jpg'
    if (mimetype.includes('png')) return '.png'
    if (mimetype.includes('webp')) return '.webp'
    if (mimetype.includes('mp4')) return '.mp4'
    if (mimetype.includes('pdf')) return '.pdf'
    if (mimetype.includes('ogg')) return '.ogg'
    return ''
}

export async function downloadIncomingMedia(webMessageInfo) {
    const info = extractMediaInfo(webMessageInfo)
    if(!info) return null

    const downloadsDir = path.join(__dirname, 'download')
    ensureDir(downloadsDir)

    const mimetype = info.content.mimetype
    const ext = guessExt(mimetype, info.kind)

    const messageId = webMessageInfo.key?.id || `${Date.now()}`
    const remoteJid = (webMessageInfo.key?.remoteJid || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_')
    const fileBase = `${remoteJid}_${messageId}${ext}`
    const filePath = path.join(downloadsDir, fileBase)
    
    const buffer = await downloadMessageMediaBuffer(webMessageInfo, 'buffer', {}, logger)

    fs.writeFileSync(filePath, buffer)

    return {
        kind: info.kind, 
        mimetype, 
        caption: info.caption || null,
        fileName: info.fileName || fileBase,
        savedAs: fileBase,
        path: filePath,
        size: buffer.length
    }
}



const logger = P({level: process.env.LOG_LEVEL || 'info'})

let sock = null
let latestQR = null
let connectionState = 'idle'
let lastDisconnectError

function safeJson(err){
    return{
        message: err?.message,
        name: err?.name,
        stack: err?.stack,
        responseStatus: err?.response?.status,
        responseData: err?.response?.data
    }
}

async function postWebhook(eventName, payload) {
    const url = getWebhookUrls()
    if(url.length === 0) return

    const body = {
        event: eventName,
        ts: Date.now(),
        data: payload
    }

    const config = {
        headers: process.env.N8N_TOKEN ? 
        { Authorization: `Bearer ${process.env.N8N_TOKEN}` } :
        undefined,
        timeout: 10_000,
    }

    const result = await Promise.allSettled(
        url.map(perdi => axios.post(perdi, body, config))
    )

    const failed = result
        .map((r, i) => ({r, url: url[i]}))
        .filter(x => x.r.status === 'rejected')

    if (failed.length){
        logger.warn(
            {failed: failed.map(f => ({url: f.url, err: safeJson(f.r.reason)}))},
            'some webhook posts failed'
        )
    }
}

export function getWAStatus() {
    return {
        connectionState,
        hasSocket: !!sock,
        hasQR: !!latestQR
    }
}

export async function getLatestQRAsTerminal() {
    if(!latestQR) return null
    return await QRCode.toString(latestQR, {type: 'terminal'})
}

let saveCredsFn = null;
let sessionIdActive = null;
let reloadPromise
let reconnectAttempts = 0;
const RECONNECT_BACKOFF_MS = [0, 2000, 5000, 10000];

function getReconnectDelayMs() {
    return RECONNECT_BACKOFF_MS[Math.min(reconnectAttempts, RECONNECT_BACKOFF_MS.length - 1)];
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

const pairingAttempts = new WeakMap()
const PAIRING_CODE_TIMEOUT_MS = 180_000

export async function beginPairing({ phoneNumberE164NoPlus: phone }) {
  let socket = sock
  if (!socket) throw new Error("Socket not initialized")

  const previous = pairingAttempts.get(socket)
  if (!socket.authState.creds.registered && previous?.expiresAt <= Date.now()) {
    socket = await reloadWA({ force: true }, bindWAHandlers)
  }

  if (socket.authState.creds.registered) return { alreadyPaired: true, code: null }

  const existing = pairingAttempts.get(socket)
  if (existing) {
    if (existing.phone !== phone) {
      throw Object.assign(new Error("Pairing is pending for another number"), {
        statusCode: 409,
      })
    }
    return existing.result
  }

  const attempt = { phone, expiresAt: Infinity }
  attempt.result = Promise.resolve().then(async () => {
    if (socket !== sock || connectionState === "close") {
      throw (socket === sock && lastDisconnectError) ||
        new Error("Pairing socket closed. Retry /wa/pair.")
    }
    if (!latestQR) {
      await socket.waitForConnectionUpdate(({ qr }) => Boolean(qr), 15_000)
    }
    if (socket !== sock || connectionState === "close") {
      throw (socket === sock && lastDisconnectError) ||
        new Error("Pairing socket closed. Retry /wa/pair.")
    }

    const expiresAt = Date.now() + PAIRING_CODE_TIMEOUT_MS
    const code = await socket.requestPairingCode(phone)
    attempt.expiresAt = expiresAt
    return { alreadyPaired: false, code, pending: false }
  })

  pairingAttempts.set(socket, attempt)
  try {
    return await attempt.result
  } catch (error) {
    pairingAttempts.delete(socket)
    throw error
  }
}

export function bindWAHandlers(sock) {
    onSockEvent(sock, "creds.update", async () => {
        try {
            await saveCredsFn?.();
        } catch (e) {
            logger.warn({ err: safeJson(e) }, "Failed to save WA creds");
        }
    });

    onSockEvent(sock, "connection.update", async (update) => {
        if (sock !== getSocket()) return
        const { connection, lastDisconnect, qr } = update;

        if (connection === "close") {
            latestQR = null;
            lastDisconnectError = lastDisconnect?.error
        } else if (qr) {
            latestQR = qr;
            connectionState = "qr";
        }
        if (connection) connectionState = connection;
        if (connection === "open") {
            latestQR = null;
            reconnectAttempts = 0;
        }

        if (qr && connection !== "close") {
            logger.info("QR Updated (scan from phone)");
            await postWebhook("connection.qr", { qr });
        }
        if (connection) {
            logger.info({ connection }, "Connection state update");
            await postWebhook("connection.update", { connection });
        }

        if (connection === "close") {
            const statusCode =
                lastDisconnect?.error?.output?.statusCode ||
                lastDisconnect?.error?.output?.payload?.statusCode

            if (!sock?.authState?.creds?.registered) {
                logger.warn({ statusCode }, "Closed during registration; not forcing reload")
                return
            }

            const shouldReconnect =
                statusCode !== DisconnectReason.loggedOut &&
                statusCode !== DisconnectReason.badSession

            if (shouldReconnect && sock === getSocket()) {
                const delayMs = getReconnectDelayMs()
                reconnectAttempts += 1
                if (delayMs > 0) await sleep(delayMs)
                if (sock === getSocket()) await reloadWA({ force: true }, bindWAHandlers)
            }
        }

        if (connection === "open") {
            await postWebhook("connection.open", { ok: true });
        }
    });

    onSockEvent(sock, "messages.upsert", async ({ type, messages }) => {
        try {
            await persistMessages(sessionIdActive, messages)
        } catch (error) {
            logger.error({ err: safeJson(error) }, "Failed to persist realtime messages")
        }

        for (const m of messages) {
            if (!m?.message) continue;
            const fromMe = m.key?.fromMe === true;
            const direction = fromMe ? "outgoing" : "incoming";

            const msgType = Object.keys(m.message || {})[0] || "unknown";
            const text = m.message?.conversation || m.message?.extendedTextMessage?.text || null;

            const hasMedia = !!(
                m.message?.imageMessage ||
                m.message?.videoMessage ||
                m.message?.documentMessage ||
                m.message?.audioMessage ||
                m.message?.stickerMessage
            );

            const webhookEvent = fromMe ? "messages.sent" : "messages.upsert";
            if (hasMedia) {
                // auto download media
                await storeMediaMessage(m.key?.id, m, 600);
                const mediaInfo = extractMediaInfo(m);
                if (mediaInfo) {
                    rememberMediaMessage(m);
                    await postWebhook(fromMe ? "media.sent" : "media.received", {
                        upsertType:type,
                        direction,
                        fromMe,
                        remoteJid: m.key?.remoteJidAlt ?? m.key?.remoteJid,
                        messageId: m.key?.id,
                        mkey: m.key,
                        kind: mediaInfo.kind,
                        mimetype: mediaInfo.content?.mimetype || null,
                        caption: mediaInfo.caption || null,
                        fileName: mediaInfo.fileName || null,

                        ptt: mediaInfo.ptt || false,
                        isVoiceNote: mediaInfo.isVoiceNote || false,
                        seconds: mediaInfo.seconds || null,
                        audioFetchUrl:
                            mediaInfo.kind === "audio" || mediaInfo.kind === "voice-note"
                                ? `${process.env.PUBLIC_BASE_URL}/media/audio/${m.key?.id}`
                                : null,
                        audioBase64Url:
                            mediaInfo.kind === "audio" || mediaInfo.kind === "voice-note"
                                ? `${process.env.PUBLIC_BASE_URL}/media/audio-base64/${m.key?.id}`
                                : null,

                        fetchUrl: `${process.env.PUBLIC_BASE_URL}/media/${m.key?.id}`
                    });
                }
                continue;
            }

            await postWebhook(webhookEvent, {
                upsertType: type,
                direction,
                remoteJid: m.key?.remoteJidAlt ?? m.key?.remoteJid,
                mkey: m.key,
                fromMe,
                msgType,
                text,
                hasMedia,
                messageId: m.key?.id,
                participant: m.key?.participant,
                timestamp: m.messageTimestamp
            });
        }
    });

    onSockEvent(sock, "messaging-history.set", async ({ chats, contacts, messages, syncType, progress, isLatest }) => {
        try {
            const stored = await persistHistoryPayload(sessionIdActive, { chats, contacts, messages })
            logger.info({ syncType, progress, isLatest, stored }, "WhatsApp history persisted")
            await postWebhook("messaging-history.set", { syncType, progress, isLatest, stored })
        } catch (error) {
            logger.error({ err: safeJson(error), syncType }, "Failed to persist WhatsApp history")
        }
    })

    // Optional events (enable as needed)
    // onSockEvent(sock, "messages.update", async (updates) => postWebhook("messages.update", updates));
    // onSockEvent(sock, "messages.delete", async (item) => postWebhook("messages.delete", item));
    // onSockEvent(sock, "messages.reaction", async (reactions) => postWebhook("messages.reaction", reactions));
    // onSockEvent(sock, "groups.upsert", async (groups) => postWebhook("groups.upsert", groups));
    // onSockEvent(sock, "groups.update", async (groups) => postWebhook("groups.update", groups));
    // onSockEvent(sock, "group-participants.update", async (u) => postWebhook("group-participants.update", u));
}

export async function startWA(
  sessionId = process.env.WA_SESSION_ID || "main",
  bindHandlersFn = bindWAHandlers
) {
  sessionIdActive = sessionId
  const { state, saveCreds } = await useRedisAuthState(sessionId)
  saveCredsFn = saveCreds

  const cachedKeys = makeCacheableSignalKeyStore(state.keys, logger)

  sock = makeWASocket({
    printQRInTerminal: false,
    // browser: Browsers.macOS("Desktop"),
    syncFullHistory: process.env.WA_SYNC_FULL_HISTORY !== "false",
    shouldSyncHistoryMessage: () => process.env.WA_HISTORY_SYNC_ENABLED !== "false",
    getMessage: key => getMessageContent(sessionId, key),
    markOnlineOnConnect: true,
    connectTimeoutMs: 60000,
    pairingCodeTimeoutMs: PAIRING_CODE_TIMEOUT_MS,
    keepAliveIntervalMs: 10000,
    generateHighQualityLinkPreview: true,
    patchMessageBeforeSending: (message) => {
        const requiresPatch = !!(
            message.buttonsMessage ||
            message.templateMessage ||
            message.listMessage
        );
        if (requiresPatch) {
            message = {
                viewOnceMessage: {
                    message: {
                        messageContextInfo: {
                            deviceListMetadataVersion: 2,
                            deviceListMetadata: {},
                        },
                        ...message,
                    },
                },
            };
        }

        return message;
    },
    // version: [99963, 950125916, 0],
    logger: pino({
        level: 'silent' // Set 'fatal' for production
    }),
    auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino().child({
            level: 'silent',
            stream: 'store'
        })),
    }
  })

  latestQR = null
  connectionState = "idle"
  lastDisconnectError = undefined
  if (typeof bindHandlersFn === "function") bindHandlersFn(sock)

  return sock
}

export async function reloadWA({ force = false } = {}, bindHandlersFn = bindWAHandlers) {
  if (reloadPromise) return reloadPromise
  if (!sessionIdActive) sessionIdActive = process.env.WA_SESSION_ID || "main"

  logger.warn({ force }, "Reloading WA socket")

  const previous = sock
  if (previous) {
    detachAllListeners(previous)
    if (force) hardCloseSocket(previous)
    latestQR = null
    connectionState = "close"
    lastDisconnectError = undefined
  }

  reloadPromise = startWA(sessionIdActive, bindHandlersFn)
  try {
    return await reloadPromise
  } finally {
    reloadPromise = undefined
  }
}

function normalizeWhatsAppJid(target) {
    if (!target) {
        throw new Error("Destination is required")
    }

    const value = String(target).trim()

    // Already a WhatsApp JID
    if (
        value.endsWith("@s.whatsapp.net") ||
        value.endsWith("@g.us") ||
        value.endsWith("@lid") ||
        value.endsWith("@broadcast")
    ) {
        return value
    }

    // Remove +, spaces, dashes, brackets, etc.
    const phone = value.replace(/\D/g, "")

    if (!phone) {
        throw new Error("Invalid WhatsApp destination")
    }

    return `${phone}@s.whatsapp.net`
}

function assertSocketReady() {
    if (!sock) {
        throw new Error("WhatsApp socket is not initialized")
    }

    if (connectionState !== "open") {
        throw new Error(
            `WhatsApp socket is not connected. Current state: ${connectionState}`
        )
    }

    if (!sock.authState?.creds?.registered) {
        throw new Error("WhatsApp session is not registered")
    }
}

export async function sendText(to, text, options = {}) {
    assertSocketReady()

    if (typeof text !== "string" || !text.trim()) {
        throw new Error("Text message cannot be empty")
    }

    const jid = normalizeWhatsAppJid(to)

    try {
        const result = await sock.sendMessage(
            jid,
            {
                text: text.trim(),
                ...(options.contextInfo
                    ? { contextInfo: options.contextInfo }
                    : {})
            },
            options.quoted
                ? {
                    quoted: options.quoted
                }
                : undefined
        )

        logger.info(
            {
                jid,
                messageId: result?.key?.id
            },
            "Text message sent"
        )

        return {
            jid,
            messageId: result?.key?.id || null,
            key: result?.key || null,
            message: result?.message || null
        }
    } catch (error) {
        logger.error(
            {
                jid,
                connectionState,
                registered: !!sock?.authState?.creds?.registered,
                error: safeJson(error)
            },
            "Failed to send text message"
        )

        throw new Error(
            error?.message || "Failed to send WhatsApp text message"
        )
    }
}
export async function sendTyping(toJid) {
    if(!sock) throw new Error("Socket not initialized");
    return await sock.sendPresenceUpdate('composing', toJid)
}

export async function sendAvailable(toJid) {
    if(!sock) throw new Error("Socket not initialized");
    return await sock.sendPresenceUpdate('available', toJid)
}

export async function downloadMedia(webMessageInfo) {
    if (!sock) throw new Error('Socket not initialized')
    const buffer = await downloadMediaMessage(
        webMessageInfo,
        'buffer',
        {},
        { logger }
    )
    return buffer
}

// export async function sendLottie(toJid, {
//     buffer = null,
//     imagePath = null,
//     mime = null,
//     template = "default"
// }) {
//     if (!sock) throw new Error("Socket not initialized")

//     if (!buffer && !imagePath) {
//         throw new Error("buffer or imagePath is required")
//     }

//     try {
//         const tempDir = path.join(__dirname, "temp")
//         ensureDir(tempDir)

//         const fileName = `${Date.now()}_${Math.random().toString(36).slice(2)}.was`
//         const outputPath = path.join(tempDir, fileName)

//         // pilih template (biar scalable nanti)
//         const baseFolder = path.resolve(__dirname, `lottie/${template}`)

//         await buildLottieSticker({
//             baseFolder,
//             buffer,
//             imagePath,
//             mime,
//             output: outputPath
//         })

//         const stickerBuffer = fs.readFileSync(outputPath)

//         await sock.sendMessage(toJid, {
//             sticker: stickerBuffer,
//             mimetype: "application/was"
//         })

//         // cleanup file biar VPS nggak penuh
//         fs.unlink(outputPath, () => {})

//         return true
//     } catch (err) {
//         logger.error({ err }, "sendLottie failed")
//         throw err
//     }
// }

export async function getProfilePictureURL(Jid) {
    try {
        if(!sock) throw new Error("Socket not initialized");
        const url = await sock.profilePictureUrl(Jid, image);
        if (url && !url.includes('undefined') && !url.includes('null')) {
            return url;
        }
    } catch {}
    return 'https://telegra.ph/file/a059a6a734ed202c879d3.jpg';
}

export async function resendMedia(toJid, webMessageInfo, overrideCaption = null) {
    const info = extractMediaInfo(webMessageInfo)
    if(!info) throw new Error("No media in message");
    
    const buffer = await downloadMediaMessage(webMessageInfo, 'buffer', {})
    if(info.kind === 'image'){
        return await sock.sendMessage(toJid, { image: buffer, caption: overrideCaption ?? info.caption ?? ''})
    }

    throw new Error("Unsupported media kind");
    
}
export function getSocket(){
    return sock
}

export async function fetchOlderHistory({ jid, count = 50, oldestMsgKey, oldestMsgTimestamp } = {}) {
    assertSocketReady()

    const safeCount = Math.min(Math.max(Number(count) || 50, 1), 500)
    let key = oldestMsgKey
    let timestamp = oldestMsgTimestamp

    if (!key || timestamp == null) {
        const oldest = await getOldestStoredMessage(sessionIdActive, jid)
        if (!oldest) {
            throw new Error("No stored message found for this jid; provide oldestMsgKey and oldestMsgTimestamp")
        }
        key = oldest.raw?.key
        timestamp = oldest.raw?.messageTimestamp
    }

    if (!key?.id || !key?.remoteJid || timestamp == null) {
        throw new Error("Invalid oldest message cursor")
    }

    const requestId = await sock.fetchMessageHistory(safeCount, key, timestamp)
    return { requestId, count: safeCount, oldestMsgKey: key, oldestMsgTimestamp: timestamp }
}

export async function unpairWA() {
    if (!sock) throw new Error("Socket not initialized");

    logger.warn("Unpairing / logging out WhatsApp session...");

    try {
        // 1. Logout from WhatsApp
        await sock.logout();
    } catch (e) {
        logger.warn({ err: e?.message }, "Logout failed (maybe already disconnected)");
    }

    try {
        // 2. Close socket hard
        hardCloseSocket(sock);
    } catch (e) {
        logger.warn({ err: e?.message }, "Hard close failed");
    }

    // 3. Clear local state
    sock = null;
    latestQR = null;
    connectionState = "idle";
    reconnectAttempts = 0;

    // 4. Delete session from Redis
    if (sessionIdActive) {
        await deleteRedisSession(sessionIdActive);
    }

    return true;
}
