const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const { exec } = require('child_process');
const router = express.Router();
const pino = require('pino');
const cheerio = require('cheerio');
const moment = require('moment-timezone');
const Jimp = require('jimp');
const crypto = require('crypto');
const axios = require('axios');
const { sms, downloadMediaMessage } = require("./msg");
const { handlePlayCommand } = require('./plugins/play');
const { handleCarCommand } = require('./plugins/cargame');

const {
    default: makeWASocket,
    useMultiFileAuthState,
    delay,
    getContentType,
    makeCacheableSignalKeyStore,
    Browsers,
    fetchLatestBaileysVersion,
    jidNormalizedUser,
    downloadContentFromMessage,
    proto,
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    S_WHATSAPP_NET
} = require('baileys');

const config = {
    AUTO_VIEW_STATUS: 'true',
    AUTO_LIKE_STATUS: 'true',
    AUTO_RECORDING: 'false',
    ANTI_DELETE: 'true',
    AUTO_VIEW_ONCE: 'true',
    AUTO_VV_SAME_CHAT: 'false', // 'true' කළොත් Auto View Once එකත් ඒ chat එකටම එවනවා
    AUTO_VV_TARGET_JID: '94766178215@s.whatsapp.net',
    BOT_FOOTER: '> *VORTEX MD*',
    AUTO_LIKE_EMOJI: ['💋', '🍬', '🫰', '💖', '🎈', '🎉', '🥳', '❤️', '🧸', '🐭'],
    PREFIX: '.',
    MAX_RETRIES: 3,
    GROUP_INVITE_LINK: 'https://chat.whatsapp.com/F7IbK1prI0H6w5tJUXf2zB',
    ADMIN_LIST_PATH: './admin.json',
    RCD_IMAGE_PATH: './vortexbot.jpg',
    NEWSLETTER_JID: '120363399456492644@newsletter',
    NEWSLETTER_MESSAGE_ID: '428',
    OTP_EXPIRY: 300000,
    OWNER_NUMBER: '94763513529',
    CHANNEL_LINK: 'https://whatsapp.com/channel/0029VbALrWd72WTxLzqqKG1y'
};

const activeSockets = new Map();
const socketCreationTime = new Map();
const SESSION_BASE_PATH = './session';
const NUMBER_LIST_PATH = './numbers.json';
const PLUGINS_PATH = './plugins';
const otpStore = new Map();
const tempMessageStore = new Map();
const processedDeleteIds = new Set();
const processedViewOnceIds = new Set();
const viewOnceCache = new Map(); // View Once Photo, Video & Voice RAM Cache (24h TTL)
const lastViewOnceByChat = new Map(); // Chat එකේ අන්තිමට ආපු View Once fallback cache

if (!global.viewOnceCache) global.viewOnceCache = new Map();
if (!global.lastViewOnceByChat) global.lastViewOnceByChat = new Map();

// ── GitHub Session Storage Config ──
// ⚠️ අනිවාර්යයෙන්ම PRIVATE repo එකක් පාවිච්චි කරන්න!
const GITHUB_CONFIG = {
    TOKEN: (process.env.GITHUB_TOKEN || '').trim(),
    OWNER: (process.env.GITHUB_OWNER || 'hikarii-99').trim(),
    REPO: (process.env.GITHUB_REPO || 'session').trim(),
    BRANCH: (process.env.GITHUB_BRANCH || 'main').trim()
};

if (!GITHUB_CONFIG.TOKEN) {
    console.warn('⚠️ [GitHub] GITHUB_TOKEN environment variable is NOT set! Sessions will only be saved locally.');
}

const githubUploadTimers = new Map();

function isGitHubConfigured() {
    return (
        GITHUB_CONFIG.TOKEN &&
        GITHUB_CONFIG.TOKEN !== 'YOUR_GITHUB_TOKEN' &&
        GITHUB_CONFIG.OWNER &&
        GITHUB_CONFIG.OWNER !== 'YOUR_GITHUB_USERNAME' &&
        GITHUB_CONFIG.REPO &&
        GITHUB_CONFIG.REPO !== 'YOUR_PRIVATE_REPO_NAME'
    );
}

function getGitHubHeaders() {
    return {
        Authorization: `Bearer ${GITHUB_CONFIG.TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'VORTEX-MD-BOT'
    };
}

async function githubGetFile(filePath) {
    if (!isGitHubConfigured()) return null;
    try {
        const url = `https://api.github.com/repos/${GITHUB_CONFIG.OWNER}/${GITHUB_CONFIG.REPO}/contents/${filePath}?ref=${GITHUB_CONFIG.BRANCH}`;
        const res = await axios.get(url, { headers: getGitHubHeaders(), timeout: 15000 });
        if (res.data && res.data.content) {
            const decoded = Buffer.from(res.data.content, 'base64').toString('utf8');
            return { content: decoded, sha: res.data.sha };
        }
        return null;
    } catch (err) {
        if (err.response?.status !== 404) {
            console.error(`⚠️ [GitHub GET] ${filePath}:`, err.response?.data?.message || err.message);
        }
        return null;
    }
}

async function githubPutFile(filePath, contentString, commitMessage, retry = true) {
    if (!isGitHubConfigured()) return false;
    try {
        const url = `https://api.github.com/repos/${GITHUB_CONFIG.OWNER}/${GITHUB_CONFIG.REPO}/contents/${filePath}`;
        const existing = await githubGetFile(filePath);
        const payload = {
            message: commitMessage,
            content: Buffer.from(contentString, 'utf8').toString('base64'),
            branch: GITHUB_CONFIG.BRANCH
        };
        if (existing?.sha) {
            payload.sha = existing.sha;
        }
        await axios.put(url, payload, { headers: getGitHubHeaders(), timeout: 20000 });
        return true;
    } catch (err) {
        if (err.response?.status === 409 && retry) {
            await delay(1000);
            return githubPutFile(filePath, contentString, commitMessage, false);
        }
        console.error(`❌ [GitHub PUT] ${filePath}:`, err.response?.data?.message || err.message);
        return false;
    }
}

async function githubDeleteFile(filePath, commitMessage) {
    if (!isGitHubConfigured()) return false;
    try {
        const existing = await githubGetFile(filePath);
        if (!existing?.sha) return true;
        const url = `https://api.github.com/repos/${GITHUB_CONFIG.OWNER}/${GITHUB_CONFIG.REPO}/contents/${filePath}`;
        await axios.delete(url, {
            headers: getGitHubHeaders(),
            data: {
                message: commitMessage,
                sha: existing.sha,
                branch: GITHUB_CONFIG.BRANCH
            },
            timeout: 15000
        });
        return true;
    } catch (err) {
        if (err.response?.status !== 404) {
            console.error(`❌ [GitHub DELETE] ${filePath}:`, err.response?.data?.message || err.message);
        }
        return false;
    }
}

async function uploadSessionToGitHub(number) {
    if (!isGitHubConfigured()) return;
    const sanitized = number.replace(/[^0-9]/g, '');
    const credsPath = path.join(SESSION_BASE_PATH, `session_${sanitized}`, 'creds.json');
    if (!fs.existsSync(credsPath)) return;

    try {
        const credsContent = fs.readFileSync(credsPath, 'utf8');
        const ok = await githubPutFile(
            `sessions/creds_${sanitized}.json`,
            credsContent,
            `Update session creds for ${sanitized}`
        );
        if (ok) {
            console.log(`☁️ [GitHub] Session synced for ${sanitized}`);
        }
    } catch (err) {
        console.error(`❌ [GitHub] Failed to upload session for ${sanitized}:`, err.message);
    }
}

function scheduleGitHubSessionUpload(number) {
    if (!isGitHubConfigured()) return;
    const sanitized = number.replace(/[^0-9]/g, '');
    if (githubUploadTimers.has(sanitized)) {
        clearTimeout(githubUploadTimers.get(sanitized));
    }
    // 5 seconds debounce to prevent GitHub API rate limits
    const timer = setTimeout(() => {
        githubUploadTimers.delete(sanitized);
        uploadSessionToGitHub(sanitized);
    }, 5000);
    if (timer.unref) timer.unref();
    githubUploadTimers.set(sanitized, timer);
}

async function syncNumbersToGitHub(numbers) {
    if (!isGitHubConfigured()) return;
    await githubPutFile(
        'sessions/numbers.json',
        JSON.stringify(numbers, null, 2),
        'Update connected numbers list'
    );
}

async function loadNumbersFromGitHub() {
    if (!isGitHubConfigured()) return [];
    const file = await githubGetFile('sessions/numbers.json');
    if (!file?.content) return [];
    try {
        const parsed = JSON.parse(file.content);
        if (Array.isArray(parsed)) {
            fs.writeFileSync(NUMBER_LIST_PATH, JSON.stringify(parsed, null, 2));
            return parsed;
        }
    } catch (e) {}
    return [];
}

// ── Helper: Unwrap Ephemeral, DeviceSent & ViewOnce layers ──
function unwrapMessage(m) {
    if (!m) return null;
    if (m.ephemeralMessage) return unwrapMessage(m.ephemeralMessage.message);
    if (m.deviceSentMessage) return unwrapMessage(m.deviceSentMessage.message);
    if (m.viewOnceMessage) return unwrapMessage(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMessage(m.viewOnceMessageV2.message);
    if (m.viewOnceMessageV2Extension) return unwrapMessage(m.viewOnceMessageV2Extension.message);
    return m;
}

// ── Helper: Download Media Stream to Buffer ──
async function downloadMediaBuffer(mediaContent, qType) {
    try {
        const mediaType = qType.replace('Message', '');
        const stream = await downloadContentFromMessage(mediaContent, mediaType);
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const buffer = Buffer.concat(chunks);
        if (buffer && buffer.length > 0) return buffer;
    } catch (err) {
        console.error(`⚠️ Stream download failed (${qType}):`, err.message);
    }

    // Fallback to custom ./msg downloadMediaMessage
    try {
        const fallbackBuf = await downloadMediaMessage({
            message: { [qType]: mediaContent },
            type: qType,
            msg: mediaContent
        });
        if (fallbackBuf && fallbackBuf.length > 0) return fallbackBuf;
    } catch (err) {
        console.error(`⚠️ Fallback download failed (${qType}):`, err.message);
    }

    return null;
}

// ── Plugin Loader ──
const plugins = new Map();

function loadPlugins() {
    if (!fs.existsSync(PLUGINS_PATH)) {
        fs.mkdirSync(PLUGINS_PATH, { recursive: true });
        console.log('📁 plugins/ folder created');
    }

    const files = fs.readdirSync(PLUGINS_PATH).filter(f => f.endsWith('.js'));

    for (const file of files) {
        try {
            const pluginPath = path.resolve(PLUGINS_PATH, file);
            delete require.cache[require.resolve(pluginPath)];
            const plugin = require(pluginPath);

            if (!plugin.command || typeof plugin.handler !== 'function') {
                console.warn(`⚠️ Plugin ${file} missing 'command' or 'handler'. Skipped.`);
                continue;
            }

            const commands = Array.isArray(plugin.command) ? plugin.command : [plugin.command];
            for (const cmd of commands) {
                plugins.set(cmd.toLowerCase(), plugin);
            }

            console.log(`✅ Plugin loaded: ${file} → [${commands.join(', ')}]`);
        } catch (err) {
            console.error(`❌ Failed to load plugin ${file}:`, err.message);
        }
    }

    console.log(`📦 Total plugins loaded: ${plugins.size}`);
}

// Load plugins on startup
loadPlugins();

if (!fs.existsSync(SESSION_BASE_PATH)) {
    fs.mkdirSync(SESSION_BASE_PATH, { recursive: true });
}

function loadAdmins() {
    try {
        if (fs.existsSync(config.ADMIN_LIST_PATH)) {
            return JSON.parse(fs.readFileSync(config.ADMIN_LIST_PATH, 'utf8'));
        }
        return [];
    } catch (error) {
        console.error('Failed to load admin list:', error);
        return [];
    }
}

function formatMessage(title, content, footer) {
    return `*${title}*\n\n${content}\n\n> *${footer}*`;
}

function generateOTP() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

function getSriLankaTimestamp() {
    return moment().tz('Asia/Colombo').format('YYYY-MM-DD HH:mm:ss');
}

async function cleanDuplicateFiles(number) {
    console.log(`🧹 Cleaning duplicate files skipped for ${number} (Local Mode)`);
}

async function joinGroup(socket) {
    let retries = config.MAX_RETRIES;
    const inviteCodeMatch = config.GROUP_INVITE_LINK.match(/chat\.whatsapp\.com\/([a-zA-Z0-9]+)/);
    if (!inviteCodeMatch) {
        console.error('Invalid group invite link format');
        return { status: 'failed', error: 'Invalid group invite link' };
    }
    const inviteCode = inviteCodeMatch[1];

    while (retries > 0) {
        try {
            const response = await socket.groupAcceptInvite(inviteCode);
            if (response?.gid) {
                console.log(`Successfully joined group with ID: ${response.gid}`);
                return { status: 'success', gid: response.gid };
            }
            throw new Error('No group ID in response');
        } catch (error) {
            retries--;
            let errorMessage = error.message || 'Unknown error';
            if (error.message.includes('not-authorized')) {
                errorMessage = 'Bot is not authorized to join (possibly banned)';
            } else if (error.message.includes('conflict')) {
                errorMessage = 'Bot is already a member of the group';
            } else if (error.message.includes('gone')) {
                errorMessage = 'Group invite link is invalid or expired';
            }
            console.warn(`Failed to join group, retries left: ${retries}`, errorMessage);
            if (retries === 0) {
                return { status: 'failed', error: errorMessage };
            }
            await delay(2000 * (config.MAX_RETRIES - retries));
        }
    }
    return { status: 'failed', error: 'Max retries reached' };
}

async function sendAdminConnectMessage(socket, number, groupResult) {
    const admins = loadAdmins();
    const caption = formatMessage(
        '💖 CONNECTED SUCCESS 💖',
        `📱 Number: ${number}\n💙 Status: Connected Local Mode`,
        'VORTEX MD WORKING'
    );

    for (const admin of admins) {
        try {
            await socket.sendMessage(
                `${admin}@s.whatsapp.net`,
                {
                    image: { url: config.RCD_IMAGE_PATH },
                    caption
                }
            );
        } catch (error) {
            console.error(`Failed to send connect message to admin ${admin}:`, error);
        }
    }
}

async function sendOTP(socket, number, otp) {
    const userJid = jidNormalizedUser(socket.user.id);
    const message = formatMessage(
        '🔑 OTP VERIFICATION',
        `Your OTP for config update is: *${otp}*\nThis OTP will expire in 5 minutes.`,
        'POWERED BY VORTEX MD'
    );

    try {
        await socket.sendMessage(userJid, { text: message });
        console.log(`OTP ${otp} sent to ${number}`);
    } catch (error) {
        console.error(`Failed to send OTP to ${number}:`, error);
        throw error;
    }
}

async function setupStatusHandlers(socket) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        const message = messages[0];
        if (!message?.key || message.key.remoteJid !== 'status@broadcast' || !message.key.participant || message.key.remoteJid === config.NEWSLETTER_JID) return;

        try {
            if (config.AUTO_RECORDING === 'true' && message.key.remoteJid) {
                await socket.sendPresenceUpdate("recording", message.key.remoteJid);
            }

            if (config.AUTO_VIEW_STATUS === 'true') {
                let retries = config.MAX_RETRIES;
                while (retries > 0) {
                    try {
                        await socket.readMessages([message.key]);
                        break;
                    } catch (error) {
                        retries--;
                        console.warn(`Failed to read status, retries left: ${retries}`, error);
                        if (retries === 0) throw error;
                        await delay(1000 * (config.MAX_RETRIES - retries));
                    }
                }
            }

            if (config.AUTO_LIKE_STATUS === 'true') {
                const randomEmoji = config.AUTO_LIKE_EMOJI[Math.floor(Math.random() * config.AUTO_LIKE_EMOJI.length)];
                let retries = config.MAX_RETRIES;
                while (retries > 0) {
                    try {
                        await socket.sendMessage(
                            message.key.remoteJid,
                            { react: { text: randomEmoji, key: message.key } },
                            { statusJidList: [message.key.participant] }
                        );
                        console.log(`Reacted to status with ${randomEmoji}`);
                        break;
                    } catch (error) {
                        retries--;
                        console.warn(`Failed to react to status, retries left: ${retries}`, error);
                        if (retries === 0) throw error;
                        await delay(1000 * (config.MAX_RETRIES - retries));
                    }
                }
            }
        } catch (error) {
            console.error('Status handler error:', error);
        }
    });
}

// ── Anti-Delete Core Function ──
async function processAntiDelete(socket, deletedKey) {
    if (config.ANTI_DELETE !== 'true' || !deletedKey?.id) return;
    if (processedDeleteIds.has(deletedKey.id)) return;

    const originalMsg = tempMessageStore.get(deletedKey.id);
    if (!originalMsg || !originalMsg.message) return;

    processedDeleteIds.add(deletedKey.id);
    if (processedDeleteIds.size > 500) {
        const firstId = processedDeleteIds.values().next().value;
        processedDeleteIds.delete(firstId);
    }

    try {
        const botJid = jidNormalizedUser(socket.user.id);
        const chatJid = originalMsg.key.remoteJid;
        const isGroup = chatJid.endsWith('@g.us');
        const originalSender = originalMsg.key.participant || (originalMsg.key.fromMe ? botJid : originalMsg.key.remoteJid);

        let fromName = 'Private';
        if (isGroup) {
            try {
                const groupMetadata = await socket.groupMetadata(chatJid);
                fromName = groupMetadata?.subject ? `${groupMetadata.subject}` : chatJid;
            } catch (e) {
                fromName = chatJid;
            }
        }

        const unwrappedContent = unwrapMessage(originalMsg.message);
        const msgType = getContentType(unwrappedContent);
        const footer = `\n\n${config.BOT_FOOTER || '> *VORTEX MD*'}`;

        let alertText = `🚫 *𝑨𝒏𝒕𝒊 𝒅𝒆𝒍𝒆𝒕𝒆 𝒂𝒍𝒆𝒓𝒕* 🚫\n\n`;
        alertText += `*👤 𝒔𝒆𝒏𝒅𝒆𝒓:* @${originalSender.split('@')[0]}\n`;
        alertText += `*🏡 𝒇𝒓𝒐𝒎:* ${fromName}\n`;

        if (msgType === 'conversation' || msgType === 'extendedTextMessage') {
            const deletedText = msgType === 'conversation'
                ? unwrappedContent.conversation
                : unwrappedContent.extendedTextMessage?.text || '';
            alertText += `*🌿 𝒅𝒆𝒍𝒆𝒕𝒆 𝒎𝒔𝒈:* ${deletedText}`;

            await socket.sendMessage(botJid, { text: alertText + footer, mentions: [originalSender] }, { quoted: originalMsg });
        } else if (msgType === 'imageMessage' || msgType === 'videoMessage' || msgType === 'audioMessage' || msgType === 'documentMessage' || msgType === 'stickerMessage') {
            let mediaBuffer = await downloadMediaBuffer(unwrappedContent[msgType], msgType);
            if (!mediaBuffer) return;

            if (msgType === 'imageMessage') {
                let cap = unwrappedContent.imageMessage?.caption;
                let msgText = cap ? cap : '[Image]';
                alertText += `*🌿 𝒅𝒆𝒍𝒆𝒕𝒆 𝒎𝒔𝒈:* ${msgText}`;
                await socket.sendMessage(botJid, { image: mediaBuffer, caption: alertText + footer, mentions: [originalSender] }, { quoted: originalMsg });
            } else {
                alertText += `*🌿 𝒅𝒆𝒍𝒆𝒕𝒆 𝒎𝒔𝒈:* [${msgType.replace('Message', ' File')}]`;
                await socket.sendMessage(botJid, { text: alertText + footer, mentions: [originalSender] }, { quoted: originalMsg });

                if (msgType === 'videoMessage') {
                    await socket.sendMessage(botJid, { video: mediaBuffer, caption: unwrappedContent.videoMessage?.caption || '' });
                } else if (msgType === 'audioMessage') {
                    await socket.sendMessage(botJid, { audio: mediaBuffer, mimetype: unwrappedContent.audioMessage?.mimetype || 'audio/mp4', ptt: unwrappedContent.audioMessage?.ptt || false });
                } else if (msgType === 'documentMessage') {
                    await socket.sendMessage(botJid, { document: mediaBuffer, mimetype: unwrappedContent.documentMessage?.mimetype || 'application/octet-stream', fileName: unwrappedContent.documentMessage?.fileName || 'document' });
                } else if (msgType === 'stickerMessage') {
                    await socket.sendMessage(botJid, { sticker: mediaBuffer });
                }
            }
        }
    } catch (error) {
        console.error('❌ Anti-Delete Error:', error.message);
    }
}

async function handleMessageRevocation(socket, number) {
    socket.ev.on('messages.delete', async ({ keys }) => {
        if (!keys || keys.length === 0) return;
        for (const key of keys) {
            await processAntiDelete(socket, key);
        }
    });
}

async function resize(image, width, height) {
    let oyy = await Jimp.read(image);
    let kiyomasa = await oyy.resize(width, height).getBufferAsync(Jimp.MIME_JPEG);
    return kiyomasa;
}

function capital(string) {
    return string.charAt(0).toUpperCase() + string.slice(1);
}

const createSerial = (size) => {
    return crypto.randomBytes(size).toString('hex').slice(0, size);
}

async function oneViewmeg(socket, isOwner, msg, sender) {
    if (isOwner) {
        try {
            const akuru = sender;
            const quot = msg;
            if (quot) {
                if (quot.imageMessage?.viewOnce) {
                    let cap = quot.imageMessage?.caption || "";
                    let anu = await socket.downloadAndSaveMediaMessage(quot.imageMessage);
                    await socket.sendMessage(akuru, { image: { url: anu }, caption: cap });
                } else if (quot.videoMessage?.viewOnce) {
                    let cap = quot.videoMessage?.caption || "";
                    let anu = await socket.downloadAndSaveMediaMessage(quot.videoMessage);
                    await socket.sendMessage(akuru, { video: { url: anu }, caption: cap });
                } else if (quot.audioMessage?.viewOnce) {
                    let cap = quot.audioMessage?.caption || "";
                    let anu = await socket.downloadAndSaveMediaMessage(quot.audioMessage);
                    await socket.sendMessage(akuru, { audio: { url: anu }, caption: cap });
                } else if (quot.viewOnceMessageV2?.message?.imageMessage) {
                    let cap = quot.viewOnceMessageV2?.message?.imageMessage?.caption || "";
                    let anu = await socket.downloadAndSaveMediaMessage(quot.viewOnceMessageV2.message.imageMessage);
                    await socket.sendMessage(akuru, { image: { url: anu }, caption: cap });
                } else if (quot.viewOnceMessageV2?.message?.videoMessage) {
                    let cap = quot.viewOnceMessageV2?.message?.videoMessage?.caption || "";
                    let anu = await socket.downloadAndSaveMediaMessage(quot.viewOnceMessageV2.message.videoMessage);
                    await socket.sendMessage(akuru, { video: { url: anu }, caption: cap });
                } else if (quot.viewOnceMessageV2Extension?.message?.audioMessage) {
                    let cap = quot.viewOnceMessageV2Extension?.message?.audioMessage?.caption || "";
                    let anu = await socket.downloadAndSaveMediaMessage(quot.viewOnceMessageV2Extension.message.audioMessage);
                    await socket.sendMessage(akuru, { audio: { url: anu }, caption: cap });
                }
            }
        } catch (error) {}
    }
}

function setupCommandHandlers(socket, number) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages) {
            if (!msg.message || msg.key.remoteJid === 'status@broadcast' || msg.key.remoteJid === config.NEWSLETTER_JID) continue;

            // ── AUTO VIEW ONCE + UNIFIED CACHE (Photo / Video / Voice) ──
            if (msg.key?.id && !processedViewOnceIds.has(msg.key.id)) {
                let rawInner = msg.message;
                while (rawInner?.ephemeralMessage?.message || rawInner?.deviceSentMessage?.message) {
                    rawInner = rawInner.ephemeralMessage?.message || rawInner.deviceSentMessage?.message;
                }

                const voWrapper =
                    rawInner?.viewOnceMessage?.message ||
                    rawInner?.viewOnceMessageV2?.message ||
                    rawInner?.viewOnceMessageV2Extension?.message ||
                    null;

                const unwrappedIncoming = unwrapMessage(msg.message);
                const incomingType = unwrappedIncoming ? getContentType(unwrappedIncoming) : null;

                const isViewOnce = Boolean(
                    voWrapper ||
                    (incomingType && unwrappedIncoming[incomingType]?.viewOnce)
                );

                if (isViewOnce && (incomingType === 'imageMessage' || incomingType === 'videoMessage' || incomingType === 'audioMessage')) {
                    const msgId = msg.key.id;
                    const chatJid = msg.key.remoteJid;
                    processedViewOnceIds.add(msgId);
                    if (processedViewOnceIds.size > 500) {
                        const firstId = processedViewOnceIds.values().next().value;
                        processedViewOnceIds.delete(firstId);
                    }

                    const mediaObj = unwrappedIncoming[incomingType];

                    // External plugins (vv.js) එක්කත් sync වෙන්න global cache එකටත් save කරනවා
                    if (mediaObj?.mediaKey) {
                        const globalEntry = { type: incomingType.replace('Message', ''), media: mediaObj };
                        global.viewOnceCache.set(msgId, globalEntry);
                        if (chatJid) {
                            global.lastViewOnceByChat.set(chatJid, { id: msgId, data: globalEntry, time: Date.now() });
                        }
                        if (global.viewOnceCache.size > 150) {
                            const oldestGlobal = global.viewOnceCache.keys().next().value;
                            global.viewOnceCache.delete(oldestGlobal);
                        }
                    }

                    const downloadPromise = (async () => {
                        try {
                            const buf = await downloadMediaBuffer(mediaObj, incomingType);
                            if (!buf || buf.length === 0) {
                                viewOnceCache.delete(msgId);
                                console.error(`❌ [AUTO VV] Download returned empty for ${msgId}`);
                                return null;
                            }

                            console.log(`✅ [AUTO VV] Downloaded ${incomingType} (${msgId}) - ${(buf.length / 1024).toFixed(1)} KB`);

                            // Auto View Once ON නම් එවෙලෙම යවනවා
                            if (config.AUTO_VIEW_ONCE === 'true') {
                                const botJid = jidNormalizedUser(socket.user.id);
                                const targetJid = config.AUTO_VV_TARGET_JID;
                                const recipients = config.AUTO_VV_SAME_CHAT === 'true'
                                    ? [chatJid]
                                    : [...new Set([targetJid, botJid].filter(Boolean))];

                                const isGroupChat = chatJid.endsWith('@g.us');
                                const senderJid = msg.key.participant || (msg.key.fromMe ? botJid : chatJid);

                                let fromName = 'Private Chat';
                                if (isGroupChat) {
                                    try {
                                        const gMeta = await socket.groupMetadata(chatJid);
                                        fromName = gMeta?.subject || chatJid;
                                    } catch (e) {
                                        fromName = chatJid;
                                    }
                                }

                                const origCaption = mediaObj?.caption ? `\n💬 *Caption:* ${mediaObj.caption}` : '';
                                const infoText =
                                    `🔓 *AUTO VIEW ONCE* 🔓\n\n` +
                                    `👤 *Sender:* @${senderJid.split('@')[0]}\n` +
                                    `🏡 *From:* ${fromName}${origCaption}\n\n` +
                                    `${config.BOT_FOOTER || '> *VORTEX MD*'}`;

                                for (const jid of recipients) {
                                    try {
                                        if (incomingType === 'imageMessage') {
                                            await socket.sendMessage(jid, {
                                                image: buf,
                                                caption: infoText,
                                                mentions: [senderJid]
                                            }, config.AUTO_VV_SAME_CHAT === 'true' ? { quoted: msg } : {});
                                        } else if (incomingType === 'videoMessage') {
                                            await socket.sendMessage(jid, {
                                                video: buf,
                                                caption: infoText,
                                                mentions: [senderJid]
                                            }, config.AUTO_VV_SAME_CHAT === 'true' ? { quoted: msg } : {});
                                        } else if (incomingType === 'audioMessage') {
                                            await socket.sendMessage(jid, {
                                                text: infoText,
                                                mentions: [senderJid]
                                            }, config.AUTO_VV_SAME_CHAT === 'true' ? { quoted: msg } : {});
                                            await socket.sendMessage(jid, {
                                                audio: buf,
                                                mimetype: mediaObj?.mimetype || 'audio/mp4',
                                                ptt: mediaObj?.ptt ?? true
                                            });
                                        }
                                    } catch (sendErr) {
                                        console.error(`❌ [AUTO VV] Failed sending to ${jid}:`, sendErr.message);
                                    }
                                }
                                console.log(`🚀 [AUTO VV] Sent ${incomingType} to ${recipients.join(', ')}`);
                            }

                            return {
                                buffer: buf,
                                type: incomingType,
                                caption: mediaObj?.caption || '',
                                mimetype: mediaObj?.mimetype || '',
                                ptt: mediaObj?.ptt ?? true
                            };
                        } catch (err) {
                            viewOnceCache.delete(msgId);
                            console.error(`❌ [AUTO VV] Error (${msgId}):`, err.message);
                            return null;
                        }
                    })();

                    viewOnceCache.set(msgId, downloadPromise);
                    if (chatJid) {
                        lastViewOnceByChat.set(chatJid, {
                            id: msgId,
                            promise: downloadPromise,
                            time: Date.now()
                        });
                    }

                    // පැය 24කින් RAM cache එකෙන් auto මකලා දානවා
                    const expiryTimer = setTimeout(() => {
                        viewOnceCache.delete(msgId);
                    }, 24 * 60 * 60 * 1000);
                    if (expiryTimer.unref) expiryTimer.unref();

                    if (viewOnceCache.size > 100) {
                        const oldestKey = viewOnceCache.keys().next().value;
                        viewOnceCache.delete(oldestKey);
                    }
                }
            }

            const type = getContentType(msg.message);
            if (!msg.message) continue;
            msg.message = (getContentType(msg.message) === 'ephemeralMessage') ? msg.message.ephemeralMessage.message : msg.message;

            // ── ANTI-DELETE: Check if this message is a Revoke (Delete) event ──
            if (msg.message?.protocolMessage && (msg.message.protocolMessage.type === 0 || msg.message.protocolMessage.type === 'REVOKE')) {
                await processAntiDelete(socket, msg.message.protocolMessage.key);
                continue;
            }

            // ── ANTI-DELETE: Store incoming messages in memory (Raw object to preserve Buffer/mediaKey) ──
            if (msg.key?.id && msg.message && !msg.message.protocolMessage) {
                tempMessageStore.set(msg.key.id, msg);
                if (tempMessageStore.size > 500) {
                    const oldestKey = tempMessageStore.keys().next().value;
                    tempMessageStore.delete(oldestKey);
                }
            }

            const sanitizedNumber = number.replace(/[^0-9]/g, '');
            const m = sms(socket, msg);
            const quoted = type == "extendedTextMessage" && msg.message.extendedTextMessage.contextInfo != null
                ? msg.message.extendedTextMessage.contextInfo.quotedMessage || []
                : [];

            const rawBody = (type === 'conversation') ? msg.message.conversation
                : msg.message?.extendedTextMessage?.contextInfo?.hasOwnProperty('quotedMessage') ? msg.message.extendedTextMessage.text
                : (type == 'interactiveResponseMessage') ? msg.message.interactiveResponseMessage?.nativeFlowResponseMessage && JSON.parse(msg.message.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson)?.id
                : (type == 'templateButtonReplyMessage') ? msg.message.templateButtonReplyMessage?.selectedId
                : (type == 'extendedTextMessage') ? msg.message.extendedTextMessage.text
                : (type == 'imageMessage') && msg.message.imageMessage.caption ? msg.message.imageMessage.caption
                : (type == 'videoMessage') && msg.message.videoMessage.caption ? msg.message.videoMessage.caption
                : (type == 'buttonsResponseMessage') ? msg.message.buttonsResponseMessage?.selectedButtonId
                : (type == 'listResponseMessage') ? msg.message.listResponseMessage?.singleSelectReply?.selectedRowId
                : (type == 'messageContextInfo') ? (msg.message.buttonsResponseMessage?.selectedButtonId || msg.message.listResponseMessage?.singleSelectReply?.selectedRowId || msg.text)
                : (type === 'viewOnceMessage') ? (msg.message[type]?.message?.imageMessage?.caption || msg.message[type]?.message?.videoMessage?.caption || "")
                : (type === "viewOnceMessageV2") ? (msg.msg?.message?.imageMessage?.caption || msg.msg?.message?.videoMessage?.caption || "")
                : '';

            const body = typeof rawBody === 'string' ? rawBody : (typeof rawBody === 'number' ? String(rawBody) : '');

            let sender = msg.key.remoteJid;
            const nowsender = msg.key.fromMe ? (socket.user.id.split(':')[0] + '@s.whatsapp.net' || socket.user.id) : (msg.key.participant || msg.key.remoteJid);
            const senderNumber = nowsender.split('@')[0];
            const developers = `${config.OWNER_NUMBER}`;
            const botNumber = socket.user.id.split(':')[0];
            const isbot = botNumber.includes(senderNumber);
            const isOwner = isbot ? isbot : developers.includes(senderNumber);
            var prefix = config.PREFIX;
            var isCmd = body.startsWith(prefix);
            const from = msg.key.remoteJid;
            const isGroup = from.endsWith("@g.us");
            const command = isCmd ? body.slice(prefix.length).trim().split(' ').shift().toLowerCase() : '';
            var args = body.trim().split(/ +/).slice(1);

            socket.downloadAndSaveMediaMessage = async(message, filename, attachExtension = true) => {
                let quoted = message.msg ? message.msg : message;
                let mime = (message.msg || message).mimetype || '';
                let messageType = message.mtype ? message.mtype.replace(/Message/gi, '') : mime.split('/')[0];
                const stream = await downloadContentFromMessage(quoted, messageType);
                let buffer = Buffer.from([]);
                for await (const chunk of stream) {
                    buffer = Buffer.concat([buffer, chunk]);
                }
                let type = await FileType.fromBuffer(buffer);
                trueFileName = attachExtension ? (filename + '.' + type.ext) : filename;
                await fs.writeFileSync(trueFileName, buffer);
                return trueFileName;
            };

            // ── VIEW ONCE HANDLER (.vv, .vvv & Secret Emojis) ──
            const currentMsg = unwrapMessage(msg.message);
            const rawText = (
                body ||
                currentMsg?.conversation ||
                currentMsg?.extendedTextMessage?.text ||
                ''
            ).trim();
            const lowerText = rawText.toLowerCase();

            const secretEmojis = ['😪', '😌', '🥲', '😅', '😮', '😶‍🌫️', '🤔', '🤫', '🫣', '👀', '🗿', '🫠', '🤭', '😳', '🤨', '😐', '😑', '🙄'];

            const isPublicVv = (
                command === 'vv' ||
                command === 'vvv' ||
                lowerText === '.vv' ||
                lowerText === 'vv' ||
                lowerText === '.vvv' ||
                lowerText === 'vvv'
            );
            const isSecretEmoji = secretEmojis.includes(rawText);

            if (isPublicVv || isSecretEmoji) {
                try {
                    const contextInfo =
                        currentMsg?.extendedTextMessage?.contextInfo ||
                        currentMsg?.imageMessage?.contextInfo ||
                        currentMsg?.videoMessage?.contextInfo;
                    const stanzaId = contextInfo?.stanzaId;
                    const qMsg = contextInfo?.quotedMessage;

                    if (!qMsg && !stanzaId) {
                        if (isPublicVv) {
                            await socket.sendMessage(sender, { text: "⚠️ *Please reply to a View Once message with .vv*" }, { quoted: msg });
                        }
                        continue;
                    }

                    if (isPublicVv) {
                        await socket.sendMessage(sender, { react: { text: '⏳', key: msg.key } });
                    }

                    let buffer = null;
                    let qType = null;
                    let origCaption = '';
                    let origMime = '';
                    let origPtt = true;

                    // 1. Pre-downloaded RAM Cache එකෙන් ගන්නවා (stanzaId)
                    if (stanzaId && viewOnceCache.has(stanzaId)) {
                        const cachedData = await viewOnceCache.get(stanzaId);
                        if (cachedData && cachedData.buffer) {
                            buffer = cachedData.buffer;
                            qType = cachedData.type;
                            origCaption = cachedData.caption || '';
                            origMime = cachedData.mimetype || '';
                            origPtt = cachedData.ptt ?? true;
                            console.log(`🚀 [VV] Loaded from RAM Cache! Type: ${qType}`);
                        }
                    }

                    // 2. Cache එකේ නැත්නම් tempMessageStore හෝ Quoted Message එකෙන් try කරනවා
                    if (!buffer) {
                        const storedOriginal = stanzaId ? tempMessageStore.get(stanzaId)?.message : null;
                        const unwrappedQuoted = unwrapMessage(storedOriginal || qMsg);
                        qType = unwrappedQuoted ? getContentType(unwrappedQuoted) : null;

                        if (unwrappedQuoted && (qType === 'imageMessage' || qType === 'videoMessage' || qType === 'audioMessage')) {
                            console.log(`🚀 [VV] Trying fallback (${storedOriginal ? 'Store' : 'Quoted'}) | Type: ${qType}`);
                            buffer = await downloadMediaBuffer(unwrappedQuoted[qType], qType);
                            origCaption = unwrappedQuoted[qType]?.caption || '';
                            origMime = unwrappedQuoted[qType]?.mimetype || '';
                            origPtt = unwrappedQuoted[qType]?.ptt ?? true;
                        }
                    }

                    // 3. Final Fallback: මේ chat එකේ අන්තිම විනාඩි 15 ඇතුළත ආපු View Once එක ගන්නවා
                    if (!buffer && lastViewOnceByChat.has(sender)) {
                        const lastEntry = lastViewOnceByChat.get(sender);
                        if (lastEntry && (Date.now() - lastEntry.time < 15 * 60 * 1000)) {
                            const cachedData = await lastEntry.promise;
                            if (cachedData && cachedData.buffer) {
                                buffer = cachedData.buffer;
                                qType = cachedData.type;
                                origCaption = cachedData.caption || '';
                                origMime = cachedData.mimetype || '';
                                origPtt = cachedData.ptt ?? true;
                                console.log(`🚀 [VV] Loaded from Chat Fallback Cache! Type: ${qType}`);
                            }
                        }
                    }

                    if (!buffer || buffer.length === 0) {
                        if (isPublicVv) {
                            await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                            await socket.sendMessage(sender, { text: "❌ *Failed to extract View Once media (Sent before bot started or expired).*" }, { quoted: msg });
                        }
                        continue;
                    }

                    const capLine = origCaption ? `\n\n💬 *Caption:* ${origCaption}` : '';
                    let mediaPayload = {};
                    if (qType === 'imageMessage') {
                        mediaPayload = {
                            image: buffer,
                            mimetype: origMime || 'image/jpeg',
                            caption: `🔓 *View Once Image Unlocked*${capLine}\n\n${config.BOT_FOOTER || '> *VORTEX MD*'}`
                        };
                    } else if (qType === 'videoMessage') {
                        mediaPayload = {
                            video: buffer,
                            mimetype: origMime || 'video/mp4',
                            caption: `🔓 *View Once Video Unlocked*${capLine}\n\n${config.BOT_FOOTER || '> *VORTEX MD*'}`
                        };
                    } else if (qType === 'audioMessage') {
                        mediaPayload = {
                            audio: buffer,
                            mimetype: origMime || 'audio/mp4',
                            ptt: origPtt
                        };
                    }

                    if (isSecretEmoji) {
                        const botJid = jidNormalizedUser(socket.user.id);
                        const targetJid = config.AUTO_VV_TARGET_JID;
                        const recipients = [...new Set([targetJid, botJid].filter(Boolean))];

                        for (const jid of recipients) {
                            await socket.sendMessage(jid, mediaPayload);
                        }
                    } else {
                        // .vv / .vvv -> කෙලින්ම ඒ chat එකටම යවනවා
                        await socket.sendMessage(sender, mediaPayload, { quoted: msg });
                        await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });
                    }

                    console.log(`✅ [VV] View Once media sent successfully! Mode: ${isSecretEmoji ? 'Secret Emoji' : 'Same Chat (.vv)'}`);
                } catch (err) {
                    console.error('❌ View Once Handler Error:', err.message);
                    if (isPublicVv) {
                        await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                        await socket.sendMessage(sender, { text: "⚠️ *An error occurred while fetching the View Once media.*" }, { quoted: msg });
                    }
                }
                continue;
            }
            // ──────────────────────────────────────────────────────────────────

            if (!command) continue;

            // ── Plugin context object ──
            const ctx = {
                socket,
                msg,
                sender,
                from,
                body,
                args,
                command,
                isOwner,
                isGroup,
                quoted,
                senderNumber,
                prefix,
                config,
                m,
                activeSockets,
                formatMessage
            };

            try {
                // ── Check plugins first ──
                if (plugins.has(command)) {
                    const plugin = plugins.get(command);
                    if (plugin.ownerOnly && !isOwner) {
                        await socket.sendMessage(sender, { text: '🚷 *Only owner can use this command!*' }, { quoted: msg });
                        continue;
                    }
                    await plugin.handler(ctx);
                    continue;
                }

                // ── Built-in commands ──
                switch (command) {
                    case 'alive': {
                        const startTime = socketCreationTime.get(number) || Date.now();
                        const uptime = Math.floor((Date.now() - startTime) / 1000);
                        const hours = Math.floor(uptime / 3600);
                        const minutes = Math.floor((uptime % 3600) / 60);
                        const seconds = Math.floor(uptime % 60);

                        const captionText = `\n╭————◉◉◉————🍁\n⏰ Bot Uptime: ${hours}h ${minutes}m ${seconds}s\n🟢 Active session: ${activeSockets.size}\n╰————◉◉◉————🍁\n\n🔢 Your Number: ${number}\n`;

                        await socket.sendPresenceUpdate('recording', m.chat);

                        await socket.sendMessage(m.chat, {
                            audio: { url: "https://github.com/NethminaPansil/jki/raw/refs/heads/main/ElevenLabs_2026-10-01T12_27_16_Siren%20-%20Natural%20realistic%20conversational%20voice_pvc_sp88_s14_sb68_v4(2).ogg" },
                            mimetype: 'audio/ogg; codecs=opus',
                            ptt: true
                        }, { quoted: msg });

                        const templateButtons = [
                            { buttonId: `${config.PREFIX}menu`, buttonText: { displayText: 'MENU' }, type: 1 },
                            { buttonId: `${config.PREFIX}owner`, buttonText: { displayText: 'OWNER' }, type: 1 }
                        ];

                        await socket.sendMessage(m.chat, {
                            buttons: templateButtons,
                            headerType: 1,
                            viewOnce: true,
                            image: { url: "https://files.catbox.moe/wh9ttz.jpg" },
                            caption: `VORTEX MD ALIVE NOW\n\n${captionText}`,
                        }, { quoted: msg });

                        break;
                    }

                    case 'play': {
                        const q = msg.message?.conversation ||
                                  msg.message?.extendedTextMessage?.text ||
                                  msg.message?.imageMessage?.caption ||
                                  msg.message?.videoMessage?.caption || '';
                        const query = q.trim().replace(/^.play\s+/i, "");

                        await handlePlayCommand(socket, msg, query);
                        break;
                    }

                    case 'car': {
                        const q = msg.message?.conversation ||
                                  msg.message?.extendedTextMessage?.text ||
                                  msg.message?.imageMessage?.caption ||
                                  msg.message?.videoMessage?.caption || '';
                        const query = q.trim().replace(/^.car\s+/i, "");

                        await handleCarCommand(socket, msg);
                        break;
                    }

                    case 'menu2': {
                        const pluginList = [...plugins.keys()].map(cmd => `┃ *\`${config.PREFIX}${cmd}\`*`).join('\n');
                        const captionText = `\n➤ Available Commands..!! 🌐💬*\n\n┏━━━━━━━━━━━ ◉◉➤\n┃ *\`${config.PREFIX}alive\`*\n┃ • Show bot status\n┃\n┃ *\`${config.PREFIX}fancy\`*\n┃ • View Fancy Text\n┃\n┃ *\`${config.PREFIX}bomb\`*\n┃ • Send Bomb Message\n┃\n┃ *\`${config.PREFIX}deleteme\`*\n┃ • Delete your session\n${pluginList ? '┃\n' + pluginList + '\n' : ''}┗━━━━━━━━━━━ ◉◉➔\n`;

                        const templateButtons = [
                            { buttonId: `${config.PREFIX}alive`, buttonText: { displayText: 'ALIVE' }, type: 1 },
                            { buttonId: `${config.PREFIX}owner`, buttonText: { displayText: 'OWNER' }, type: 1 }
                        ];

                        await socket.sendMessage(m.chat, {
                            buttons: templateButtons,
                            headerType: 1,
                            viewOnce: true,
                            image: { url: "https://files.catbox.moe/jcx2qo.jpg" },
                            caption: `VORTEX MINI BOT MENU\n\n${captionText}`,
                        }, { quoted: msg });
                        break;
                    }

                    case 'ping': {
                        await socket.sendMessage(sender, { react: { text: "🚀", key: msg.key } });
                        var inital = new Date().getTime();
                        const { key } = await socket.sendMessage(sender, { text: '```Ping!!!```' });
                        var final = new Date().getTime();
                        await socket.sendMessage(sender, { text: '*Pong* *' + (final - inital) + ' ms* ', edit: key });
                        break;
                    }
                    case 'owner': {
                        const ownerNumber = '+94763513529';
                        const ownerName = 'Pansilu Nethmina';
                        const organization = '*VORTEX MD* WHATSAPP BOT DEVELOPER 🍬';

                        const vcard = 'BEGIN:VCARD\n' +
                                      'VERSION:3.0\n' +
                                      `FN:${ownerName}\n` +
                                      `ORG:${organization};\n` +
                                      `TEL;type=CELL;type=VOICE;waid=${ownerNumber.replace('+', '')}:${ownerNumber}\n` +
                                      'END:VCARD';

                        try {
                            const sent = await socket.sendMessage(from, {
                                contacts: { displayName: ownerName, contacts: [{ vcard }] }
                            });
                            await socket.sendMessage(from, {
                                text: `*VORTEX MD OWNER*\n\n👤 Name: ${ownerName}\n📞 Number: ${ownerNumber}\n\n> POWERED BY VORTEX MD`,
                                contextInfo: {
                                    mentionedJid: [`${ownerNumber.replace('+', '')}@s.whatsapp.net`],
                                    quotedMessageId: sent.key.id
                                }
                            }, { quoted: msg });
                        } catch (err) {
                            console.error('❌ Owner command error:', err.message);
                        }
                        break;
                    }
                    case 'aiimg': {
                        const q = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || msg.message?.videoMessage?.caption || '';
                        const prompt = q.trim();

                        if (!prompt) {
                            await socket.sendMessage(sender, { text: '🎨 *Please provide a prompt to generate an AI image.*' });
                            break;
                        }

                        try {
                            await socket.sendMessage(sender, { text: '🧠 *Creating your AI image...*' });
                            const apiUrl = `https://api.siputzx.my.id/api/ai/flux?prompt=${encodeURIComponent(prompt)}`;
                            const response = await axios.get(apiUrl, { responseType: 'arraybuffer' });

                            if (!response || !response.data) {
                                await socket.sendMessage(sender, { text: '❌ *API did not return a valid image.*' });
                                break;
                            }

                            const imageBuffer = Buffer.from(response.data, 'binary');
                            await socket.sendMessage(sender, {
                                image: imageBuffer,
                                caption: `🧠 *VORTEX MD AI IMAGE*\n\n📌 Prompt: ${prompt}`
                            }, { quoted: msg });
                        } catch (err) {
                            await socket.sendMessage(sender, { text: `❗ *An error occurred:* ${err.message}` });
                        }
                        break;
                    }
                    case 'fancy': {
                        const q = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || msg.message?.videoMessage?.caption || '';
                        const text = q.trim().replace(/^.fancy\s+/i, "");

                        if (!text) {
                            await socket.sendMessage(sender, { text: "❌ *Please provide text to convert into fancy fonts.*" });
                            break;
                        }

                        try {
                            const apiUrl = `https://www.dark-yasiya-api.site/other/font?text=${encodeURIComponent(text)}`;
                            const response = await axios.get(apiUrl);

                            if (!response.data.status || !response.data.result) {
                                await socket.sendMessage(sender, { text: "❌ *Error fetching fonts from API.*" });
                                break;
                            }

                            const fontList = response.data.result.map(font => `*${font.name}:*\n${font.result}`).join("\n\n");
                            await socket.sendMessage(sender, { text: `🎨 *Fancy Fonts Converter*\n\n${fontList}\n\n_VORTEX MD_` }, { quoted: msg });
                        } catch (err) {
                            await socket.sendMessage(sender, { text: "⚠️ *An error occurred while converting to fancy fonts.*" });
                        }
                        break;
                    }
                    case 'pair': {
                        const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
                        const q = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
                        const number = q.replace(/^[.\/!]pair\s*/i, '').trim();

                        if (!number) {
                            await socket.sendMessage(sender, { text: '*📌 Usage:* .pair +9476066XXXX' }, { quoted: msg });
                            break;
                        }

                        try {
                            const url = `https://sulamini-965f457bb5bc.herokuapp.com/code?number=${encodeURIComponent(number)}`;
                            const response = await fetch(url);
                            const bodyText = await response.text();
                            let result = JSON.parse(bodyText);

                            if (!result || !result.code) {
                                await socket.sendMessage(sender, { text: '❌ Failed to retrieve pairing code.' }, { quoted: msg });
                                break;
                            }

                            await socket.sendMessage(sender, { text: `> *VORTEX MD PAIR CODE SUCCESS* ✅\n\n*🔑 Your pairing code is:* ${result.code}` }, { quoted: msg });
                            await delay(2000);
                            await socket.sendMessage(sender, { text: `${result.code}` }, { quoted: msg });
                        } catch (err) {
                            await socket.sendMessage(sender, { text: '❌ An error occurred.' }, { quoted: msg });
                        }
                        break;
                    }
                    case 'bomb': {
                        const isOwnerUser = senderNumber === config.OWNER_NUMBER;
                        const isBotUser = activeSockets.has(senderNumber);

                        if (!isOwnerUser && !isBotUser) {
                            await socket.sendMessage(sender, { text: '🚷 *Only authorized users can use this!*' }, { quoted: msg });
                            break;
                        }

                        const q = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
                        const [target, text, countRaw] = q.split(',').map(x => x?.trim());
                        const count = parseInt(countRaw) || 5;

                        if (!target || !text) {
                            await socket.sendMessage(sender, { text: '📌 *Usage:* .bomb <number>,<message>,<count>' }, { quoted: msg });
                            break;
                        }

                        const jid = `${target.replace(/[^0-9]/g, '')}@s.whatsapp.net`;
                        if (count > 20) {
                            await socket.sendMessage(sender, { text: '❌ *Limit is 20 messages.*' }, { quoted: msg });
                            break;
                        }

                        for (let i = 0; i < count; i++) {
                            await socket.sendMessage(jid, { text });
                            await delay(700);
                        }

                        await socket.sendMessage(sender, { text: `✅ Bomb sent to ${target} — ${count}x` }, { quoted: msg });
                        break;
                    }
                    case 'ai': {
                        const GEMINI_API_KEY = 'AIzaSyDKG2kbHCfenwjiFhQCk-m3EXFotzmrrW4';
                        const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`;
                        const q = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';

                        if (!q || q.trim() === '') {
                            await socket.sendMessage(sender, { text: "මම VORTEX AI 💋" }, { quoted: msg });
                            break;
                        }

                        const prompt = `ඔබගේ නම VORTEX AI. ඔබ සාමාන්‍ය කෙල්ලෙක් වගේ flirty/loving විදිහට සිංහලෙන් කෙටි ලයින් 1-2 කින් උත්තර දෙන්න. User Message: ${q}`;
                        try {
                            const response = await axios.post(GEMINI_API_URL, { contents: [{ parts: [{ text: prompt }] }] });
                            const aiResponse = response?.data?.candidates?.[0]?.content?.parts?.[0]?.text;
                            await socket.sendMessage(sender, { text: aiResponse || "❌ Error processing AI response." }, { quoted: msg });
                        } catch (err) {
                            await socket.sendMessage(sender, { text: "❌ AI Error occurred." }, { quoted: msg });
                        }
                        break;
                    }
                    case 'plugins': {
                        const list = [...plugins.keys()];
                        if (list.length === 0) {
                            await socket.sendMessage(sender, { text: '📦 *No plugins loaded.*' }, { quoted: msg });
                            break;
                        }
                        const text = `📦 *Loaded Plugins (${list.length})*\n\n` + list.map(c => `• ${config.PREFIX}${c}`).join('\n');
                        await socket.sendMessage(sender, { text }, { quoted: msg });
                        break;
                    }
                    case 'deleteme': {
                        const cleanNum = number.replace(/[^0-9]/g, '');
                        const sessionPath = path.join(SESSION_BASE_PATH, `session_${cleanNum}`);
                        if (fs.existsSync(sessionPath)) {
                            fs.removeSync(sessionPath);
                        }
                        await deleteSessionFromGitHub(cleanNum);
                        if (activeSockets.has(cleanNum)) {
                            activeSockets.get(cleanNum).ws.close();
                            activeSockets.delete(cleanNum);
                            socketCreationTime.delete(cleanNum);
                        }
                        await socket.sendMessage(sender, {
                            image: { url: config.RCD_IMAGE_PATH },
                            caption: formatMessage('🗑️ SESSION DELETED', '✅ Your session has been deleted from local & GitHub.', 'VORTEX MD')
                        });
                        break;
                    }
                }
            } catch (error) {
                console.error('Command handler error:', error);
            }
        }
    });
}

function setupMessageHandlers(socket) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.remoteJid === 'status@broadcast' || msg.key.remoteJid === config.NEWSLETTER_JID) return;

        if (config.AUTO_RECORDING === 'true') {
            try {
                await socket.sendPresenceUpdate('recording', msg.key.remoteJid);
            } catch (error) {}
        }
    });
}

async function deleteSessionFromGitHub(number) {
    const sanitized = number.replace(/[^0-9]/g, '');
    if (!isGitHubConfigured()) {
        console.log(`🗑 GitHub session removal skipped for ${sanitized} (GitHub not configured).`);
        return;
    }
    await githubDeleteFile(`sessions/creds_${sanitized}.json`, `Delete session for ${sanitized}`);
    try {
        let numbers = [];
        if (fs.existsSync(NUMBER_LIST_PATH)) {
            numbers = JSON.parse(fs.readFileSync(NUMBER_LIST_PATH, 'utf8'));
        } else {
            numbers = await loadNumbersFromGitHub();
        }
        const updated = numbers.filter(n => n !== sanitized);
        fs.writeFileSync(NUMBER_LIST_PATH, JSON.stringify(updated, null, 2));
        await syncNumbersToGitHub(updated);
        console.log(`🗑 [GitHub] Removed session & number for ${sanitized}`);
    } catch (err) {
        console.error(`❌ [GitHub] Cleanup error for ${sanitized}:`, err.message);
    }
}

async function restoreSession(number) {
    const sanitized = number.replace(/[^0-9]/g, '');
    const sessionPath = path.join(SESSION_BASE_PATH, `session_${sanitized}`);
    const credsPath = path.join(sessionPath, 'creds.json');

    if (fs.existsSync(credsPath)) {
        return true;
    }

    if (!isGitHubConfigured()) return false;

    const file = await githubGetFile(`sessions/creds_${sanitized}.json`);
    if (file?.content) {
        fs.ensureDirSync(sessionPath);
        fs.writeFileSync(credsPath, file.content, 'utf8');
        console.log(`☁️ [GitHub] Restored session for ${sanitized}`);
        return true;
    }
    return false;
}

async function loadUserConfig(number) {
    return { ...config };
}

async function updateUserConfig(number, newConfig) {
    console.log(`💾 Local config update logs handled.`);
}

function setupAutoRestart(socket, number) {
    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const isRegistered = socket.authState?.creds?.registered;
            const sanitized = number.replace(/[^0-9]/g, '');

            console.log(`⚠️ [DISCONNECT] ${sanitized} | statusCode: ${statusCode} | registered: ${isRegistered}`);

            // 515 (Restart Required) ආවොත් session මකන්නේ නැතුව, ආයේ pairing code ඉල්ලන්නේ නැතුව reconnect වෙනවා
            if (statusCode === 515) {
                console.log(`🔄 [515] Pairing restart required for ${sanitized}, reconnecting without new code...`);
                activeSockets.delete(sanitized);
                const mockRes = { headersSent: true, send: () => {}, status: () => mockRes };
                await EmpirePair(sanitized, mockRes, true);
                return;
            }

            // 401 (Logged Out) වුණොත් විතරක් session එක මකනවා
            if (statusCode === 401) {
                console.log(`User ${sanitized} logged out (401). Cleaning up session.`);
                const sessionPath = path.join(SESSION_BASE_PATH, `session_${sanitized}`);
                if (fs.existsSync(sessionPath)) {
                    fs.removeSync(sessionPath);
                }
                activeSockets.delete(sanitized);
                socketCreationTime.delete(sanitized);
                await deleteSessionFromGitHub(sanitized);
                if (fs.existsSync(NUMBER_LIST_PATH)) {
                    try {
                        let numbers = JSON.parse(fs.readFileSync(NUMBER_LIST_PATH, 'utf8'));
                        if (numbers.includes(sanitized)) {
                            numbers = numbers.filter(n => n !== sanitized);
                            fs.writeFileSync(NUMBER_LIST_PATH, JSON.stringify(numbers, null, 2));
                        }
                    } catch (e) {}
                }
            } else if (isRegistered) {
                console.log(`Connection lost for ${sanitized}, attempting reconnect...`);
                await delay(5000);
                activeSockets.delete(sanitized);
                socketCreationTime.delete(sanitized);
                const mockRes = { headersSent: true, send: () => {}, status: () => mockRes };
                await EmpirePair(sanitized, mockRes, true);
            } else {
                // Pair වෙන්න කලින් timeout වුණොත් session මකන්නේ නැතුව log කරලා නවතිනවා
                console.log(`❌ Pairing failed/timed out for ${sanitized} (code: ${statusCode})`);
                activeSockets.delete(sanitized);
                socketCreationTime.delete(sanitized);
            }
        }
    });
}

async function EmpirePair(number, res, isReconnect = false) {
    let sanitizedNumber = String(number).replace(/[^0-9]/g, '');
    // 076... වගේ ලංකාවේ නම්බර් එකක් ආවොත් auto 9476... කරනවා
    if (sanitizedNumber.startsWith('0') && sanitizedNumber.length === 10) {
        sanitizedNumber = '94' + sanitizedNumber.slice(1);
    }
    const sessionPath = path.join(SESSION_BASE_PATH, `session_${sanitizedNumber}`);

    // Reconnect එකක් නෙවෙයි නම් (අලුතින් pair කරද්දී) පරණ භාගෙට හැදුණ unregistered session තිබ්බොත් මකනවා
    if (!isReconnect) {
        await restoreSession(sanitizedNumber);
        const credsPath = path.join(sessionPath, 'creds.json');
        if (fs.existsSync(credsPath)) {
            try {
                const existingCreds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                if (!existingCreds?.registered) {
                    fs.removeSync(sessionPath);
                    console.log(`🧹 Cleaned stale unregistered session for ${sanitizedNumber}`);
                }
            } catch (e) {
                fs.removeSync(sessionPath);
            }
        }
    } else {
        await restoreSession(sanitizedNumber);
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const logger = pino({ level: 'silent' });

    try {
        const socket = makeWASocket({
            version: [2, 3000, 1056491763],
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            logger,
            printQRInTerminal: false,
            browser: ["Ubuntu", "Chrome", "20.0.04"],
            syncFullHistory: false,
            markOnlineOnConnect: false
        });

        socketCreationTime.set(sanitizedNumber, Date.now());

        setupStatusHandlers(socket);
        setupCommandHandlers(socket, sanitizedNumber);
        setupMessageHandlers(socket);
        setupAutoRestart(socket, sanitizedNumber);
        handleMessageRevocation(socket, sanitizedNumber);

        // Reconnect එකේදී (515 වගේ) ආයේ requestPairingCode call කරන්නේ නෑ!
        if (!isReconnect && !socket.authState.creds.registered) {
            let retries = config.MAX_RETRIES;
            let code;
            await delay(2000);
            while (retries > 0) {
                try {
                    code = await socket.requestPairingCode(sanitizedNumber);
                    if (code) break;
                } catch (error) {
                    console.error(`Error requesting pairing code for ${sanitizedNumber}:`, error?.message || error);
                    retries--;
                    await delay(2000);
                }
            }
            if (!res.headersSent) {
                if (code) {
                    res.send({ code });
                } else {
                    res.status(500).send({ error: 'Failed to generate pairing code' });
                }
            }
        } else {
            if (!res.headersSent) {
                res.send({ status: 'already_registered' });
            }
        }

        socket.ev.on('creds.update', async () => {
            await saveCreds();
            scheduleGitHubSessionUpload(sanitizedNumber);
        });

        socket.ev.on('connection.update', async (update) => {
            const { connection } = update;
            if (connection === 'open') {
                try {
                    console.log(`✅ Connected: ${sanitizedNumber}`);
                    activeSockets.set(sanitizedNumber, socket);

                    // 1. මුලින්ම Session එකයි Number එකයි GitHub එකට Save කරනවා
                    await uploadSessionToGitHub(sanitizedNumber);

                    let numbers = [];
                    if (fs.existsSync(NUMBER_LIST_PATH)) {
                        try {
                            numbers = JSON.parse(fs.readFileSync(NUMBER_LIST_PATH, 'utf8'));
                        } catch (e) {
                            numbers = [];
                        }
                    } else if (isGitHubConfigured()) {
                        numbers = await loadNumbersFromGitHub();
                    }
                    if (!numbers.includes(sanitizedNumber)) {
                        numbers.push(sanitizedNumber);
                        fs.writeFileSync(NUMBER_LIST_PATH, JSON.stringify(numbers, null, 2));
                        await syncNumbersToGitHub(numbers);
                    }

                    // 2. ඊටපස්සේ Welcome Message සහ Group Join කරනවා
                    await delay(3000);
                    const userJid = jidNormalizedUser(socket.user.id);
                    await joinGroup(socket).catch(() => {});

                    try {
                        await socket.sendMessage(userJid, {
                            image: { url: config.RCD_IMAGE_PATH },
                            caption: formatMessage('🎉 VORTEX MD CONNECTED 🎉', `✅ Connected successfully!\n\n🔢 Number: ${sanitizedNumber}`, 'GITHUB SESSION SYNC ACTIVE')
                        });
                    } catch (imgErr) {
                        await socket.sendMessage(userJid, {
                            text: formatMessage('🎉 VORTEX MD CONNECTED 🎉', `✅ Connected successfully!\n\n🔢 Number: ${sanitizedNumber}`, 'GITHUB SESSION SYNC ACTIVE')
                        }).catch(() => {});
                    }

                    await sendAdminConnectMessage(socket, sanitizedNumber, { status: 'success' }).catch(() => {});
                } catch (error) {
                    console.error('Connection opening error:', error);
                }
            }
        });
    } catch (error) {
        console.error('Pairing error:', error);
        if (!res.headersSent) {
            res.status(503).send({ error: 'Service Unavailable' });
        }
    }
}

router.get('/', async (req, res) => {
    const { number } = req.query;
    if (!number) {
        return res.status(400).send({ error: 'Number parameter is required' });
    }

    if (activeSockets.has(number.replace(/[^0-9]/g, ''))) {
        return res.status(200).send({ status: 'already_connected', message: 'Already connected' });
    }

    await EmpirePair(number, res);
});

router.get('/active', (req, res) => {
    res.status(200).send({ count: activeSockets.size, numbers: Array.from(activeSockets.keys()) });
});

router.get('/ping', (req, res) => {
    res.status(200).send({ status: 'active', message: 'VORTEX MINI Local is running', activesession: activeSockets.size });
});

async function autoReconnectAllSessions() {
    try {
        let numbers = [];
        if (isGitHubConfigured()) {
            console.log('☁️ [GitHub] Checking saved sessions on GitHub...');
            numbers = await loadNumbersFromGitHub();
        }
        if (numbers.length === 0 && fs.existsSync(NUMBER_LIST_PATH)) {
            numbers = JSON.parse(fs.readFileSync(NUMBER_LIST_PATH, 'utf8'));
        }
        if (!numbers || numbers.length === 0) {
            console.log('ℹ️ No saved sessions found to auto-reconnect.');
            return;
        }
        console.log(`🔄 Auto-reconnecting ${numbers.length} saved session(s)...`);
        for (const num of numbers) {
            const cleanNum = String(num).replace(/[^0-9]/g, '');
            if (!cleanNum || activeSockets.has(cleanNum)) continue;
            const mockRes = { headersSent: true, send: () => {}, status: () => mockRes };
            await EmpirePair(cleanNum, mockRes, true);
            await delay(3000);
        }
    } catch (err) {
        console.error('❌ Auto-reconnect error:', err.message);
    }
}

// Bot restart වුණ ගමන්ම GitHub එකේ තියෙන sessions ඔක්කොම Auto-Connect කරනවා
setTimeout(() => {
    autoReconnectAllSessions();
}, 3000);

router.get('/connect-all', async (req, res) => {
    try {
        let numbers = [];
        if (isGitHubConfigured()) {
            numbers = await loadNumbersFromGitHub();
        }
        if (numbers.length === 0 && fs.existsSync(NUMBER_LIST_PATH)) {
            numbers = JSON.parse(fs.readFileSync(NUMBER_LIST_PATH, 'utf8'));
        }
        if (numbers.length === 0) return res.status(404).send({ error: 'No numbers found' });

        const results = [];
        for (const number of numbers) {
            if (activeSockets.has(number)) continue;
            const mockRes = { headersSent: true, send: () => {}, status: () => mockRes };
            await EmpirePair(number, mockRes, true);
            results.push({ number, status: 'initiated' });
            await delay(2000);
        }
        res.status(200).send({ status: 'success', connections: results });
    } catch (error) {
        res.status(500).send({ error: 'Failed' });
    }
});

// Reload plugins without restart
router.get('/reload-plugins', (req, res) => {
    plugins.clear();
    loadPlugins();
    res.status(200).send({ status: 'reloaded', count: plugins.size, plugins: [...plugins.keys()] });
});

process.on('exit', () => {
    activeSockets.forEach((socket, number) => {
        try {
            socket.ws?.close();
        } catch (e) {}
    });
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err);
    exec(`pm2 restart ${process.env.PM2_NAME || 'VORTEX-MINI-main'}`);
});

module.exports = router;
