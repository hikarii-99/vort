const fs = require('fs');
const path = require('path');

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

const { downloadContentFromMessage, jidNormalizedUser } = baileys;

const BOT_DIR = path.resolve(__dirname, '..');
const ONLY_LIST_FILE = path.join(BOT_DIR, 'status_only.json');

// ── Load / Save "Only Share With" List ──
function loadOnlyList() {
    try {
        if (fs.existsSync(ONLY_LIST_FILE)) {
            const data = JSON.parse(fs.readFileSync(ONLY_LIST_FILE, 'utf8'));
            if (Array.isArray(data)) {
                return [...new Set(data.filter(j => typeof j === 'string' && j.endsWith('@s.whatsapp.net')))];
            }
        }
    } catch {}
    return [];
}

function saveOnlyList(list) {
    fs.writeFileSync(ONLY_LIST_FILE, JSON.stringify([...new Set(list)], null, 2));
}

function normalizePhoneToJid(input) {
    let num = String(input || '').replace(/[^0-9]/g, '');
    if (!num || num.length < 7) return null;
    if (num.startsWith('0') && num.length === 10) {
        num = '94' + num.slice(1);
    }
    return `${num}@s.whatsapp.net`;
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

function extractTargetJids(msg, args) {
    const jids = new Set();
    const unwrapped = unwrapMsg(msg.message);
    const ctxInfo = unwrapped?.extendedTextMessage?.contextInfo;

    for (const mJid of ctxInfo?.mentionedJid || []) {
        if (mJid.endsWith('@s.whatsapp.net') || mJid.endsWith('@lid')) {
            jids.add(jidNormalizedUser(mJid));
        }
    }

    if (ctxInfo?.participant && (ctxInfo.participant.endsWith('@s.whatsapp.net') || ctxInfo.participant.endsWith('@lid'))) {
        jids.add(jidNormalizedUser(ctxInfo.participant));
    } else if (msg.key?.remoteJid?.endsWith('@s.whatsapp.net') && (!args || args.length === 0)) {
        jids.add(jidNormalizedUser(msg.key.remoteJid));
    }

    const rawTokens = (args || []).join(' ').split(/[\s,]+/).filter(Boolean);
    for (const token of rawTokens) {
        const jid = normalizePhoneToJid(token);
        if (jid) jids.add(jid);
    }

    return [...jids];
}

const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'audioMessage', 'stickerMessage', 'documentMessage'];

function findMedia(rawMsg) {
    const unwrapped = unwrapMsg(rawMsg);
    if (!unwrapped) return null;

    for (const key of MEDIA_KEYS) {
        if (unwrapped[key]) return { type: key, media: unwrapped[key] };
    }

    const ctxInfo =
        unwrapped?.extendedTextMessage?.contextInfo ||
        unwrapped?.imageMessage?.contextInfo ||
        unwrapped?.videoMessage?.contextInfo;

    const quotedUnwrapped = unwrapMsg(ctxInfo?.quotedMessage);
    if (quotedUnwrapped) {
        for (const key of MEDIA_KEYS) {
            if (quotedUnwrapped[key]) return { type: key, media: quotedUnwrapped[key] };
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

async function buildPayload(msg, caption) {
    const target = findMedia(msg.message);
    if (target) {
        const buf = await downloadBuf(target.media, target.type);
        const mime = target.media?.mimetype || '';

        if (target.type === 'imageMessage') {
            return { payload: { image: buf, caption }, isText: false };
        }
        if (target.type === 'videoMessage') {
            return { payload: { video: buf, caption }, isText: false };
        }
        if (target.type === 'audioMessage') {
            return {
                payload: { audio: buf, mimetype: mime || 'audio/mp4', ptt: Boolean(target.media?.ptt) },
                isText: false
            };
        }
        if (target.type === 'stickerMessage') {
            return { payload: { sticker: buf }, isText: false };
        }
        if (target.type === 'documentMessage') {
            return {
                payload: {
                    document: buf,
                    mimetype: mime || 'application/octet-stream',
                    fileName: target.media?.fileName || 'file'
                },
                isText: false
            };
        }
    }

    if (caption) {
        return { payload: { text: caption }, isText: true };
    }

    return null;
}

module.exports = {
    command: ['upsw', 'uploadstatus', 'sw', 'swadd', 'swdel', 'swlist', 'swtag', 'swmention'],
    description: 'Upload WhatsApp Status using native Baileys sendStatus / sendStatusMentions',
    ownerOnly: true,

    handler: async ({ socket, msg, sender, from, args, command, prefix }) => {
        const chat = sender || from || msg.key.remoteJid;

        try {
            // ── 1. ADD TO ONLY-SHARE-WITH LIST ──
            if (command === 'swadd') {
                const targets = extractTargetJids(msg, args).filter(j => j.endsWith('@s.whatsapp.net'));
                if (targets.length === 0) {
                    return await socket.sendMessage(
                        chat,
                        { text: `❌ *Usage:* \`${prefix}swadd 076xxxxxxx\` (or reply/tag a contact)` },
                        { quoted: msg }
                    );
                }

                const list = loadOnlyList();
                let added = 0;
                for (const jid of targets) {
                    if (!list.includes(jid)) {
                        list.push(jid);
                        added++;
                    }
                }
                saveOnlyList(list);

                return await socket.sendMessage(
                    chat,
                    { text: `✅ *Added ${added} contact(s) to Only Share With list!*\n👥 *Total:* ${list.length}` },
                    { quoted: msg }
                );
            }

            // ── 2. REMOVE FROM ONLY-SHARE-WITH LIST ──
            if (command === 'swdel') {
                if ((args[0] || '').toLowerCase() === 'all') {
                    saveOnlyList([]);
                    return await socket.sendMessage(
                        chat,
                        { text: '🗑️ *Only Share With list cleared!*' },
                        { quoted: msg }
                    );
                }

                const targets = extractTargetJids(msg, args);
                if (targets.length === 0) {
                    return await socket.sendMessage(
                        chat,
                        { text: `❌ *Usage:* \`${prefix}swdel 076xxxxxxx\` or \`${prefix}swdel all\`` },
                        { quoted: msg }
                    );
                }

                const list = loadOnlyList();
                const updated = list.filter(jid => !targets.includes(jid));
                const removed = list.length - updated.length;
                saveOnlyList(updated);

                return await socket.sendMessage(
                    chat,
                    { text: `🗑️ *Removed ${removed} contact(s).*\n👥 *Remaining:* ${updated.length}` },
                    { quoted: msg }
                );
            }

            // ── 3. VIEW ONLY-SHARE-WITH LIST ──
            if (command === 'swlist') {
                const list = loadOnlyList();
                if (list.length === 0) {
                    return await socket.sendMessage(
                        chat,
                        { text: `📋 *Only Share With list is empty.*\n\nUse \`${prefix}swadd 076xxxxxxx\` to add contacts.` },
                        { quoted: msg }
                    );
                }

                const textList = list.map((jid, i) => `${i + 1}. @${jid.split('@')[0]}`).join('\n');
                return await socket.sendMessage(
                    chat,
                    {
                        text: `🔒 *Only Share With List (${list.length})*\n\n${textList}\n\n> *VORTEX MD*`,
                        mentions: list
                    },
                    { quoted: msg }
                );
            }

            // ── 4. STATUS MENTION (.swtag / .swmention) ──
            if (command === 'swtag' || command === 'swmention') {
                if (typeof socket.sendStatusMentions !== 'function') {
                    throw new Error('socket.sendStatusMentions is not available in this Baileys version.');
                }

                const caption = (args || []).join(' ').replace(/@\d+/g, '').trim();
                const targets = extractTargetJids(msg, []);
                const built = await buildPayload(msg, caption);

                if (!built) {
                    return await socket.sendMessage(
                        chat,
                        { text: `❌ *Usage:* Reply to media or send text:\n\`${prefix}${command} @user <caption/text>\`` },
                        { quoted: msg }
                    );
                }

                await socket.sendMessage(chat, { react: { text: '⏳', key: msg.key } });

                const mentionTarget = targets.length === 1 ? targets[0] : (targets.length > 1 ? targets : chat);
                await socket.sendStatusMentions(chat, {
                    ...built.payload,
                    mentions: mentionTarget
                });

                await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
                return await socket.sendMessage(
                    chat,
                    { text: `✅ *Status Mention Uploaded!*\n\n> *VORTEX MD*` },
                    { quoted: msg }
                );
            }

            // ── 5. UPLOAD STATUS (.upsw / .sw / .uploadstatus) ──
            if (typeof socket.sendStatus !== 'function') {
                throw new Error('socket.sendStatus is not available in this Baileys version.');
            }

            const onlyList = loadOnlyList();
            if (onlyList.length === 0) {
                return await socket.sendMessage(
                    chat,
                    { text: `⚠️ *Only Share With list is empty!*\nAdd contacts first using \`${prefix}swadd 076xxxxxxx\`` },
                    { quoted: msg }
                );
            }

            const caption = (args || []).join(' ').trim();
            await socket.sendMessage(chat, { react: { text: '⏳', key: msg.key } });

            const built = await buildPayload(msg, caption);
            if (!built) {
                await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(
                    chat,
                    { text: `❌ *Usage:* Reply to media or send text:\n\`${prefix}${command} <text / caption>\`` },
                    { quoted: msg }
                );
            }

            const statusJidList = [
                ...new Set([
                    ...(socket.user?.id ? [jidNormalizedUser(socket.user.id)] : []),
                    ...onlyList
                ])
            ];

            await socket.sendStatus(built.payload, {
                statusJidList,
                ...(built.isText ? { backgroundColor: '#1b1b2f', font: 1 } : {})
            });

            await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
            await socket.sendMessage(
                chat,
                {
                    text: `✅ *Status Uploaded (Only Share With)!*\n🔒 *Shared with:* ${onlyList.length} contact(s)\n\n> *VORTEX MD*`
                },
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
