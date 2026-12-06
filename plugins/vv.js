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
const attachedSockets = new WeakSet();

function isWrappedViewOnce(rawMessage) {
    if (!rawMessage) return false;
    const keys = Object.keys(rawMessage).join(',');
    if (/viewOnceMessage/i.test(keys)) return true;
    if (rawMessage.ephemeralMessage?.message) {
        return isWrappedViewOnce(rawMessage.ephemeralMessage.message);
    }
    return false;
}

function extractViewOnceMedia(rawMessage) {
    if (!rawMessage) return null;

    let msg = rawMessage;
    for (let i = 0; i < 6; i++) {
        if (msg.ephemeralMessage?.message) {
            msg = msg.ephemeralMessage.message;
        } else if (msg.viewOnceMessage?.message) {
            msg = msg.viewOnceMessage.message;
        } else if (msg.viewOnceMessageV2?.message) {
            msg = msg.viewOnceMessageV2.message;
        } else if (msg.viewOnceMessageV2Extension?.message) {
            msg = msg.viewOnceMessageV2Extension.message;
        } else if (msg.documentWithCaptionMessage?.message) {
            msg = msg.documentWithCaptionMessage.message;
        } else {
            break;
        }
    }

    const wrapped = isWrappedViewOnce(rawMessage);

    if (msg.imageMessage && (msg.imageMessage.viewOnce || wrapped)) {
        return { type: 'image', media: msg.imageMessage };
    }
    if (msg.videoMessage && (msg.videoMessage.viewOnce || wrapped)) {
        return { type: 'video', media: msg.videoMessage };
    }
    if (msg.audioMessage && (msg.audioMessage.viewOnce || wrapped)) {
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

            const content = msg.message?.ephemeralMessage?.message || msg.message;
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

            // මුලින්ම cache එකෙන් බලනවා (mediaKey එක්කම තියෙන්නේ එතන), නැත්නම් quotedMsg එකෙන් ගන්නවා
            let target = (stanzaId && global.viewOnceCache.get(stanzaId)) || extractViewOnceMedia(quotedMsg);

            if (!target) {
                await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(sender, {
                    text: '❌ *Not a View Once message.*'
                }, { quoted: msg });
            }

            if (!target.media?.mediaKey || (!target.media?.url && !target.media?.directPath)) {
                await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(sender, {
                    text: '❌ *Media key not found in cache!* (Sent before bot started)'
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
