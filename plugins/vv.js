let baileys;
try {
    baileys = require('@dnuzi/baileys');
} catch {
    baileys = require('baileys');
}
const { downloadContentFromMessage } = baileys;

if (!global.viewOnceCache) {
    global.viewOnceCache = new Map();
}
if (!global.lastViewOnceByChat) {
    global.lastViewOnceByChat = new Map();
}
const attachedSockets = new WeakSet();

function extractViewOnceMedia(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'object') return null;

    let msg = rawMessage;
    let foundViewOnceWrapper = false;

    for (let i = 0; i < 10; i++) {
        if (msg.deviceSentMessage?.message) {
            msg = msg.deviceSentMessage.message;
        } else if (msg.ephemeralMessage?.message) {
            msg = msg.ephemeralMessage.message;
        } else if (msg.viewOnceMessage?.message) {
            foundViewOnceWrapper = true;
            msg = msg.viewOnceMessage.message;
        } else if (msg.viewOnceMessageV2?.message) {
            foundViewOnceWrapper = true;
            msg = msg.viewOnceMessageV2.message;
        } else if (msg.viewOnceMessageV2Extension?.message) {
            foundViewOnceWrapper = true;
            msg = msg.viewOnceMessageV2Extension.message;
        } else if (msg.documentWithCaptionMessage?.message) {
            msg = msg.documentWithCaptionMessage.message;
        } else if (msg.editedMessage?.message) {
            msg = msg.editedMessage.message;
        } else {
            break;
        }
    }

    if (msg.imageMessage && (msg.imageMessage.viewOnce || foundViewOnceWrapper)) {
        return { type: 'image', media: msg.imageMessage };
    }
    if (msg.videoMessage && (msg.videoMessage.viewOnce || foundViewOnceWrapper)) {
        return { type: 'video', media: msg.videoMessage };
    }
    if (msg.audioMessage && (msg.audioMessage.viewOnce || foundViewOnceWrapper)) {
        return { type: 'audio', media: msg.audioMessage };
    }

    return null;
}

function initViewOnceCache(socket) {
    if (!socket || attachedSockets.has(socket)) return;
    attachedSockets.add(socket);

    socket.ev.on('messages.upsert', ({ messages }) => {
        if (!Array.isArray(messages)) return;
        for (const m of messages) {
            if (!m?.message || !m?.key?.id) continue;
            const extracted = extractViewOnceMedia(m.message);
            if (extracted && extracted.media?.mediaKey) {
                global.viewOnceCache.set(m.key.id, extracted);
                if (m.key.remoteJid) {
                    global.lastViewOnceByChat.set(m.key.remoteJid, {
                        id: m.key.id,
                        data: extracted,
                        time: Date.now()
                    });
                }
                if (global.viewOnceCache.size > 150) {
                    const firstKey = global.viewOnceCache.keys().next().value;
                    global.viewOnceCache.delete(firstKey);
                }
            }
        }
    });
}

async function downloadToBuffer(mediaObj, mediaType) {
    const stream = await downloadContentFromMessage(mediaObj, mediaType);
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

module.exports = {
    command: ['vv', 'vvv'],
    description: 'Extract View Once Image, Video, or Audio to the same chat',
    ownerOnly: false,
    init: initViewOnceCache,

    handler: async ({ socket, msg, sender }) => {
        try {
            initViewOnceCache(socket);

            const content =
                msg.message?.deviceSentMessage?.message ||
                msg.message?.ephemeralMessage?.message ||
                msg.message;

            const contextInfo =
                content?.extendedTextMessage?.contextInfo ||
                content?.imageMessage?.contextInfo ||
                content?.videoMessage?.contextInfo;

            const quotedMsg = contextInfo?.quotedMessage;
            const stanzaId = contextInfo?.stanzaId;

            if (!quotedMsg) {
                return await socket.sendMessage(sender, {
                    text: '❌ *Please reply to a View Once image, video, or voice message.*'
                }, { quoted: msg });
            }

            await socket.sendMessage(sender, { react: { text: '⏳', key: msg.key } });

            // 1. Exact stanzaId එකෙන් cache එක බලනවා
            let target = stanzaId ? global.viewOnceCache.get(stanzaId) : null;

            // 2. Quoted message එකේම mediaKey තියෙනවා නම් ඒක ගන්නවා
            if (!target || !target.media?.mediaKey) {
                const fromQuoted = extractViewOnceMedia(quotedMsg);
                if (fromQuoted?.media?.mediaKey) {
                    target = fromQuoted;
                }
            }

            // 3. Fallback: මේ chat එකේ අන්තිම විනාඩි 10 ඇතුළත ආපු View Once එක ගන්නවා
            if (!target || !target.media?.mediaKey) {
                const lastInChat = global.lastViewOnceByChat.get(sender);
                if (lastInChat && (Date.now() - lastInChat.time < 10 * 60 * 1000)) {
                    target = lastInChat.data;
                }
            }

            if (!target || !target.media?.mediaKey || (!target.media?.url && !target.media?.directPath)) {
                await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(sender, {
                    text: '❌ *Media key not found!* (Make sure `vv.init(socket)` is added in `pair.js` and send a fresh View Once)'
                }, { quoted: msg });
            }

            const buffer = await downloadToBuffer(target.media, target.type);
            if (!buffer || buffer.length === 0) {
                throw new Error('Downloaded media buffer is empty.');
            }

            const originalCaption = target.media.caption ? `\n\n📝 *Caption:* ${target.media.caption}` : '';
            const finalCaption = `🔓 *View Once Extracted*${originalCaption}\n\n> *VORTEX MD*`;

            if (target.type === 'image') {
                await socket.sendMessage(sender, {
                    image: buffer,
                    mimetype: target.media.mimetype || 'image/jpeg',
                    caption: finalCaption
                }, { quoted: msg });
            } else if (target.type === 'video') {
                await socket.sendMessage(sender, {
                    video: buffer,
                    mimetype: target.media.mimetype || 'video/mp4',
                    caption: finalCaption
                }, { quoted: msg });
            } else if (target.type === 'audio') {
                await socket.sendMessage(sender, {
                    audio: buffer,
                    mimetype: target.media.mimetype || 'audio/ogg; codecs=opus',
                    ptt: Boolean(target.media.ptt)
                }, { quoted: msg });
            }

            await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });

        } catch (err) {
            console.error('VV Error:', err.message);
            await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(sender, {
                text: `❌ *Failed to extract View Once:* ${err.message}`
            }, { quoted: msg });
        }
    }
};
