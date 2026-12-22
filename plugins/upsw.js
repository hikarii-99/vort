const crypto = require('crypto');

let baileys;
try {
    baileys = require('baileys');
} catch {
    try {
        baileys = require('@dnuzi/baileys');
    } catch {
        baileys = require('@whiskeysockets/baileys');
    }
}

const {
    generateWAMessage,
    downloadContentFromMessage,
    jidNormalizedUser
} = baileys;

// ── Lightweight Contact Collector (pair.js එකේ global.store නැති නිසා) ──
const knownContacts = new Set();
const boundSockets = new WeakSet();
let lastGroupSync = 0;

function addContactJid(jid) {
    if (!jid || typeof jid !== 'string') return;
    if (jid.endsWith('@s.whatsapp.net')) {
        knownContacts.add(jidNormalizedUser(jid));
    }
}

function attachContactCollector(socket) {
    if (!socket?.ev || boundSockets.has(socket)) return;
    boundSockets.add(socket);

    socket.ev.on('contacts.upsert', (contacts) => {
        if (!Array.isArray(contacts)) return;
        for (const c of contacts) {
            addContactJid(c?.id);
            addContactJid(c?.phoneNumber);
        }
    });

    socket.ev.on('contacts.update', (updates) => {
        if (!Array.isArray(updates)) return;
        for (const c of updates) {
            addContactJid(c?.id);
            addContactJid(c?.phoneNumber);
        }
    });

    socket.ev.on('messages.upsert', ({ messages }) => {
        if (!Array.isArray(messages)) return;
        for (const msg of messages) {
            addContactJid(msg?.key?.remoteJid);
            addContactJid(msg?.key?.participant);
        }
    });
}

async function getStatusJidList(socket, config) {
    const jids = new Set();

    // 1. Bot JID & Owner JID
    if (socket.user?.id) jids.add(jidNormalizedUser(socket.user.id));
    if (config?.OWNER_NUMBER) {
        const cleanOwner = String(config.OWNER_NUMBER).replace(/[^0-9]/g, '');
        if (cleanOwner) jids.add(`${cleanOwner}@s.whatsapp.net`);
    }

    // 2. global.store (තිබුණොත්)
    for (const jid of Object.keys(global.store?.contacts || {})) {
        if (jid.endsWith('@s.whatsapp.net')) jids.add(jidNormalizedUser(jid));
    }

    // 3. Groups වල ඉන්න participants ලගෙන් contacts sync කරනවා (විනාඩි 10කට සැරයක් cache)
    if (Date.now() - lastGroupSync > 10 * 60 * 1000 && typeof socket.groupFetchAllParticipating === 'function') {
        try {
            const groups = await socket.groupFetchAllParticipating();
            for (const group of Object.values(groups || {})) {
                for (const p of group?.participants || []) {
                    addContactJid(p?.phoneNumber);
                    addContactJid(p?.id);
                }
            }
            lastGroupSync = Date.now();
        } catch {}
    }

    for (const jid of knownContacts) {
        jids.add(jid);
    }

    return [...jids];
}

// ── Helper: Unwrap & Download Media ──
function unwrapMsg(m) {
    let cur = m;
    for (let i = 0; i < 6 && cur && typeof cur === 'object'; i++) {
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else break;
    }
    return cur;
}

const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'audioMessage', 'stickerMessage', 'documentMessage'];

function findMedia(rawMsg) {
    const unwrapped = unwrapMsg(rawMsg);
    if (!unwrapped) return null;

    // 1. Direct media in the command message
    for (const key of MEDIA_KEYS) {
        if (unwrapped[key]) {
            return { type: key, media: unwrapped[key] };
        }
    }

    // 2. Quoted media
    const ctxInfo =
        unwrapped?.extendedTextMessage?.contextInfo ||
        unwrapped?.imageMessage?.contextInfo ||
        unwrapped?.videoMessage?.contextInfo;

    const quotedUnwrapped = unwrapMsg(ctxInfo?.quotedMessage);
    if (quotedUnwrapped) {
        for (const key of MEDIA_KEYS) {
            if (quotedUnwrapped[key]) {
                return { type: key, media: quotedUnwrapped[key] };
            }
        }
    }

    return null;
}

async function downloadBuf(mediaObj, msgType) {
    const mediaType = msgType.replace('Message', '');
    const stream = await downloadContentFromMessage(mediaObj, mediaType);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    if (!buf || buf.length === 0) throw new Error('Failed to download media.');
    return buf;
}

module.exports = {
    command: ['upsw', 'uploadstatus', 'sw'],
    description: 'Upload WhatsApp Status (Text, Image, Video, Audio, Sticker, Document)',
    ownerOnly: true,

    handler: async ({ socket, msg, sender, from, args, command, prefix, config }) => {
        const chat = sender || from || msg.key.remoteJid;
        attachContactCollector(socket);

        const caption = (args || []).join(' ').trim();

        try {
            const target = findMedia(msg.message);
            let payload = null;
            let isTextStatus = false;

            if (target) {
                await socket.sendMessage(chat, { react: { text: '⏳', key: msg.key } });
                const buf = await downloadBuf(target.media, target.type);
                const mime = target.media?.mimetype || '';

                if (target.type === 'imageMessage') {
                    payload = { image: buf, caption };
                } else if (target.type === 'videoMessage') {
                    payload = { video: buf, caption };
                } else if (target.type === 'audioMessage') {
                    payload = {
                        audio: buf,
                        mimetype: mime || 'audio/mp4',
                        ptt: Boolean(target.media?.ptt)
                    };
                } else if (target.type === 'stickerMessage') {
                    payload = { sticker: buf };
                } else if (target.type === 'documentMessage') {
                    payload = {
                        document: buf,
                        mimetype: mime || 'application/octet-stream',
                        fileName: target.media?.fileName || 'file'
                    };
                }
            } else if (caption) {
                await socket.sendMessage(chat, { react: { text: '⏳', key: msg.key } });
                payload = { text: caption };
                isTextStatus = true;
            } else {
                return await socket.sendMessage(
                    chat,
                    {
                        text: `❌ *Usage:* Reply to a media (Image/Video/Audio/Sticker) or send text:\n\`${prefix}${command} <text / caption>\``
                    },
                    { quoted: msg }
                );
            }

            const statusJidList = await getStatusJidList(socket, config);

            const waMsg = await generateWAMessage('status@broadcast', payload, {
                upload: socket.waUploadToServer,
                ...(isTextStatus ? { backgroundColor: '#1b1b2f', font: 1 } : {})
            });

            waMsg.message = {
                messageContextInfo: { messageSecret: crypto.randomBytes(32) },
                ...waMsg.message
            };

            await socket.relayMessage('status@broadcast', waMsg.message, {
                messageId: waMsg.key.id,
                statusJidList
            });

            await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
            await socket.sendMessage(
                chat,
                { text: `✅ *Status uploaded successfully!*\n👥 *Recipients:* ${statusJidList.length} contacts\n\n> *VORTEX MD*` },
                { quoted: msg }
            );
        } catch (err) {
            console.error('[UPSW ERROR]', err);
            await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                chat,
                { text: `❌ *Status Upload Failed:* ${err.message}` },
                { quoted: msg }
            );
        }
    }
};
