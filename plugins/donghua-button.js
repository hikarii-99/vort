'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cloudscraper = require('cloudscraper');

let baileys;
try {
    baileys = require('baileys');
} catch {
    baileys = require('@dnuzi/baileys');
}
const { generateWAMessageFromContent, proto, prepareWAMessageMedia } = baileys;

const TEMP_DIR = path.join(__dirname, 'temp_animexin');
if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
}

const MEMORY_FILE = path.join(__dirname, 'animexin_memory.json');
const BASE_URL = 'https://animexin.dev';
const DEFAULT_THUMB = 'https://u.pone.rs/lpmsdlmk.jpg';
const MAX_EPISODES_IN_MENU = 100;

// Active "All Episodes" batch jobs per chat (for .xinstop)
const activeBatches = new Map();
// In-memory cache for series details (10 min TTL)
const detailsCache = new Map();

// ── Persistent Memory Helpers ──
function loadMemory() {
    try {
        if (fs.existsSync(MEMORY_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
            if (parsed && typeof parsed === 'object') return parsed;
        }
    } catch {}
    return {};
}

function saveMemory(mem) {
    try {
        fs.writeFileSync(MEMORY_FILE, JSON.stringify(mem, null, 2));
    } catch (e) {
        console.error('[ANIMEXIN MEMORY SAVE ERROR]', e.message);
    }
}

function getSeriesProgress(chat, seriesUrl) {
    const mem = loadMemory();
    return mem[chat]?.[seriesUrl] || { completed: [], lastEpIndex: -1 };
}

function markEpisodeCompleted(chat, seriesUrl, title, epIndex) {
    const mem = loadMemory();
    if (!mem[chat]) mem[chat] = {};
    if (!mem[chat][seriesUrl]) {
        mem[chat][seriesUrl] = { title, completed: [], lastEpIndex: -1, updatedAt: Date.now() };
    }
    const entry = mem[chat][seriesUrl];
    entry.title = title;
    if (!entry.completed.includes(epIndex)) {
        entry.completed.push(epIndex);
        entry.completed.sort((a, b) => a - b);
    }
    if (epIndex > entry.lastEpIndex) {
        entry.lastEpIndex = epIndex;
    }
    entry.updatedAt = Date.now();
    saveMemory(mem);
}

function clearChatMemory(chat) {
    const mem = loadMemory();
    delete mem[chat];
    saveMemory(mem);
}

// ── Progress Formatting Helpers ──
function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, i)).toFixed(i >= 2 ? 2 : 1)} ${units[i]}`;
}

function buildProgressBar(percent, size = 12) {
    const clamped = Math.max(0, Math.min(100, percent));
    const filled = Math.round((clamped / 100) * size);
    return '█'.repeat(filled) + '░'.repeat(size - filled);
}

// ── 1. Cloudflare Bypass HTML Scraper ──
async function fetchHtmlWithRetry(url, retries = 3) {
    for (let i = 0; i < retries; i++) {
        try {
            const html = await cloudscraper.get({
                uri: url,
                headers: {
                    'User-Agent':
                        'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:124.0) Gecko/20100101 Firefox/124.0',
                    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.5',
                    Connection: 'keep-alive',
                    'Upgrade-Insecure-Requests': '1'
                },
                cloudflareMaxTimeout: 30000,
                followAllRedirects: true
            });

            if (!html || html.includes('Just a moment...')) {
                throw new Error('Cloudflare Challenge Detected');
            }

            return html;
        } catch (error) {
            console.log(`[CLOUDSCRAPE ATTEMPT ${i + 1} FAILED] - ${error.message}`);
            if (i === retries - 1) throw new Error('Cloudflare Firewall Blocked. Please try again.');
            await new Promise((res) => setTimeout(res, 3000));
        }
    }
}

// ── 2. Built-in Mediafire Scraper ──
async function getMediafireLink(url) {
    try {
        const { data } = await axios.get(url, {
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
            },
            timeout: 30000
        });

        const $ = cheerio.load(data);
        const downloadLink = $('#downloadButton').attr('href');

        if (!downloadLink) throw new Error('Download button not found on Mediafire page.');

        const fileNameMatch = downloadLink.match(/\/([^\/?#]+)[^\/]*$/);
        const fileName = fileNameMatch
            ? decodeURIComponent(fileNameMatch[1])
            : `AnimeXin_${Date.now()}.mp4`;

        return { downloadLink, fileName };
    } catch (err) {
        throw new Error(`Mediafire Bypass Failed: ${err.message}`);
    }
}

// ── 3. Direct File Download with Live Progress Callback ──
async function downloadWithRetry(url, destPath, referer, onProgress, retries = 3) {
    for (let i = 0; i < retries; i++) {
        try {
            const response = await axios({
                url,
                method: 'GET',
                responseType: 'stream',
                timeout: 120000,
                headers: {
                    'User-Agent':
                        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                    Referer: referer,
                    Connection: 'keep-alive'
                }
            });

            const totalBytes = parseInt(response.headers['content-length'] || '0', 10);
            let downloadedBytes = 0;
            let lastEmit = 0;
            let lastBytes = 0;
            const startTime = Date.now();

            response.data.on('data', (chunk) => {
                downloadedBytes += chunk.length;
                const now = Date.now();
                if (onProgress && now - lastEmit >= 2000) {
                    const deltaSec = (now - (lastEmit || startTime)) / 1000 || 1;
                    const speedBps = (downloadedBytes - lastBytes) / deltaSec;
                    const percent = totalBytes > 0 ? Math.min(99, (downloadedBytes / totalBytes) * 100) : 0;
                    lastEmit = now;
                    lastBytes = downloadedBytes;
                    onProgress({ downloadedBytes, totalBytes, percent, speedBps });
                }
            });

            const writer = fs.createWriteStream(destPath);
            response.data.pipe(writer);

            await new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', reject);
                response.data.on('error', reject);
            });

            const stats = fs.statSync(destPath);
            if (stats.size < 1024 * 1024) {
                fs.unlinkSync(destPath);
                throw new Error(
                    `Incomplete download (File size only ${(stats.size / 1024).toFixed(2)} KB). Mediafire blocked the request.`
                );
            }

            const totalSec = Math.max(0.5, (Date.now() - startTime) / 1000);
            if (onProgress) {
                onProgress({
                    downloadedBytes: stats.size,
                    totalBytes: stats.size,
                    percent: 100,
                    speedBps: stats.size / totalSec,
                    done: true
                });
            }

            return stats.size;
        } catch (error) {
            console.log(`[DOWNLOAD ATTEMPT ${i + 1} FAILED] - ${error.message}`);
            if (fs.existsSync(destPath)) {
                try { fs.unlinkSync(destPath); } catch {}
            }
            if (i === retries - 1) throw error;
            await new Promise((res) => setTimeout(res, 3000));
        }
    }
}

// ── 4. Scraper Helper Functions ──
async function searchAnimeXin(query) {
    const url = `${BASE_URL}/?s=${encodeURIComponent(query)}`;
    const html = await fetchHtmlWithRetry(url);
    const $ = cheerio.load(html);
    const results = [];

    $('.listupd article.bs').each((_, el) => {
        const article = $(el);
        const link = article.find('.bsx > a').first();
        if (!link.length) return;

        const titleEl = link.find('.tt h2[itemprop="headline"]').first();
        const typeEl = link.find('.typez').first();
        const statusEl = link.find('.epx').first();
        const imgEl = link.find('img').first();

        const title =
            (titleEl.text() && titleEl.text().trim()) ||
            (link.attr('title') && link.attr('title').trim()) ||
            null;
        const href = link.attr('href') || null;
        const thumb = imgEl.attr('data-src') || imgEl.attr('src') || null;

        if (title && href) {
            results.push({
                title,
                url: href,
                thumb,
                type: typeEl.text().trim() || 'Anime',
                status: statusEl.text().trim() || 'N/A'
            });
        }
    });

    return results;
}

async function getAnimeDetails(seriesUrl) {
    const cached = detailsCache.get(seriesUrl);
    if (cached && Date.now() - cached.time < 10 * 60 * 1000) {
        return cached.data;
    }

    const html = await fetchHtmlWithRetry(seriesUrl);
    const $ = cheerio.load(html);

    const title =
        $('h1').first().text().trim() ||
        $('meta[property="og:title"]').attr('content') ||
        'Anime';
    const thumb = $('meta[property="og:image"]').attr('content') || null;

    const episodes = [];
    const seen = new Set();

    $('a[href*="episode"]').each((i, el) => {
        const href = $(el).attr('href');
        let epTitle = $(el).text().trim();

        if (!href || seen.has(href)) return;
        if (!href.includes('animexin.dev') || !href.includes('episode')) return;

        if (!epTitle || epTitle.length < 3) {
            const match = href.match(/episode-(\d+)/i);
            epTitle = match ? `Episode ${match[1]}` : `Episode ${i + 1}`;
        }

        seen.add(href);
        episodes.push({
            title: epTitle,
            link: href.startsWith('http') ? href : BASE_URL + href
        });
    });

    episodes.sort((a, b) => {
        const numA = parseInt(a.title.match(/\d+/)?.[0] || '0', 10);
        const numB = parseInt(b.title.match(/\d+/)?.[0] || '0', 10);
        return numA - numB;
    });

    const data = { title, thumb, episodes };
    detailsCache.set(seriesUrl, { data, time: Date.now() });
    return data;
}

async function getEpisodeDownloads(episodeUrl) {
    const html = await fetchHtmlWithRetry(episodeUrl);
    const $ = cheerio.load(html);

    const title =
        $('h1').first().text().trim() ||
        $('meta[property="og:title"]').attr('content') ||
        'Episode';
    const links = [];
    const seen = new Set();

    const mfRegex = /https:\/\/www\.mediafire\.com\/file\/[^\s"'<>]+/gi;
    let match;

    while ((match = mfRegex.exec(html)) !== null) {
        const url = match[0].replace(/&amp;/g, '&').replace(/"$/, '');
        if (!seen.has(url)) {
            seen.add(url);
            links.push(url);
        }
    }

    let englishLinks = links.filter((u) => /eng|english/i.test(u));
    if (englishLinks.length === 0) englishLinks = links;

    return { title, links: englishLinks };
}

// ── 5. Single Episode Download + Live Progress + Memory Saver ──
async function processSingleEpisode({
    socket,
    chat,
    quotedMsg,
    seriesUrl,
    seriesTitle,
    episode,
    epIndex,
    batchLabel = ''
}) {
    let tempFilePath = null;
    let progressMsg = null;

    const headerTag = batchLabel ? `D O W N L O A D I N G  (${batchLabel})` : 'D O W N L O A D I N G';
    const uploadTag = batchLabel ? `U P L O A D I N G  (${batchLabel})` : 'U P L O A D I N G';
    const doneTag = batchLabel ? `C O M P L E T E D  (${batchLabel})` : 'C O M P L E T E D';

    const updateProgress = async (text) => {
        try {
            if (!progressMsg) {
                progressMsg = await socket.sendMessage(chat, { text }, { quoted: quotedMsg });
            } else {
                await socket.sendMessage(chat, { text, edit: progressMsg.key });
            }
        } catch {}
    };

    try {
        const epDownloads = await getEpisodeDownloads(episode.link);
        if (!epDownloads.links || epDownloads.links.length === 0) {
            throw new Error('No Mediafire download links found for this episode.');
        }

        const targetMediafireUrl = epDownloads.links[0];
        const mfData = await getMediafireLink(targetMediafireUrl);
        if (!mfData.downloadLink) {
            throw new Error('Could not extract Mediafire direct link.');
        }

        const directLink = mfData.downloadLink;
        const fileName = mfData.fileName;
        const uniqueTag = crypto.randomBytes(4).toString('hex');
        tempFilePath = path.join(
            TEMP_DIR,
            `${uniqueTag}_${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`
        );

        await updateProgress(
            `╭━━━〔 *${headerTag}* 〕━━━┈\n` +
            `┃\n` +
            `┃ 🎬 *Title:* ${epDownloads.title}\n` +
            `┃ 📄 *File:* ${fileName}\n` +
            `┃ 📊 *Progress:* [░░░░░░░░░░░░] 0%\n` +
            `┃ ⚡ *Speed:* Calculating...\n` +
            `┃ 📦 *Size:* 0 B / ...\n` +
            `┃\n` +
            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈`
        );

        const finalBytes = await downloadWithRetry(
            directLink,
            tempFilePath,
            targetMediafireUrl,
            ({ downloadedBytes, totalBytes, percent, speedBps }) => {
                const bar = buildProgressBar(percent);
                const pctText = totalBytes > 0 ? `${percent.toFixed(1)}%` : '...';
                const sizeText =
                    totalBytes > 0
                        ? `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`
                        : formatBytes(downloadedBytes);
                const speedText = `${formatBytes(speedBps)}/s`;

                updateProgress(
                    `╭━━━〔 *${headerTag}* 〕━━━┈\n` +
                    `┃\n` +
                    `┃ 🎬 *Title:* ${epDownloads.title}\n` +
                    `┃ 📄 *File:* ${fileName}\n` +
                    `┃ 📊 *Progress:* [${bar}] ${pctText}\n` +
                    `┃ ⚡ *Speed:* ${speedText}\n` +
                    `┃ 📦 *Size:* ${sizeText}\n` +
                    `┃\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈`
                );
            },
            3
        );

        const uploadStart = Date.now();
        await updateProgress(
            `╭━━━〔 *${uploadTag}* 〕━━━┈\n` +
            `┃\n` +
            `┃ 🎬 *Title:* ${epDownloads.title}\n` +
            `┃ 📄 *File:* ${fileName}\n` +
            `┃ ✅ *Downloaded:* 100% (${formatBytes(finalBytes)})\n` +
            `┃ 📤 *Status:* Uploading to WhatsApp...\n` +
            `┃\n` +
            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈`
        );

        const mimetype = fileName.endsWith('.mkv') ? 'video/x-matroska' : 'video/mp4';
        const finalCaption =
            `╭━━━〔 *A N I M E X I N  D L* 〕━━━┈\n` +
            `┃\n` +
            `┃ 🎬 *Episode:* ${epDownloads.title}\n` +
            `┃ 📦 *Size:* ${formatBytes(finalBytes)}\n` +
            `┃\n` +
            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
            `> *© VORTEX MD*`;

        await socket.sendMessage(
            chat,
            {
                document: { url: tempFilePath },
                mimetype,
                fileName,
                caption: finalCaption
            },
            { quoted: quotedMsg }
        );

        // Save to persistent memory
        markEpisodeCompleted(chat, seriesUrl, seriesTitle, epIndex);

        const uploadSec = Math.max(0.5, (Date.now() - uploadStart) / 1000);
        const uploadSpeed = `${formatBytes(finalBytes / uploadSec)}/s`;

        await updateProgress(
            `╭━━━〔 *${doneTag}* 〕━━━┈\n` +
            `┃\n` +
            `┃ 🎬 *Title:* ${epDownloads.title}\n` +
            `┃ 📄 *File:* ${fileName}\n` +
            `┃ 📦 *Size:* ${formatBytes(finalBytes)}\n` +
            `┃ 🚀 *Upload Speed:* ${uploadSpeed}\n` +
            `┃ ✅ *Status:* Sent & saved to memory!\n` +
            `┃\n` +
            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈`
        );

        return true;
    } catch (err) {
        await updateProgress(`❌ *Failed (${episode.title}):*\n${err.message}`);
        throw err;
    } finally {
        if (tempFilePath && fs.existsSync(tempFilePath)) {
            try { fs.unlinkSync(tempFilePath); } catch {}
        }
    }
}

// ── 6. Interactive Button Card & Reply Parser ──
async function sendInteractiveCard(socket, chat, quotedMsg, { imageUrl, bodyText, footerText, buttons }) {
    let imageMessage = null;
    try {
        const media = await prepareWAMessageMedia(
            { image: { url: imageUrl || DEFAULT_THUMB } },
            { upload: socket.waUploadToServer }
        );
        imageMessage = media.imageMessage;
    } catch {
        try {
            const media = await prepareWAMessageMedia(
                { image: { url: DEFAULT_THUMB } },
                { upload: socket.waUploadToServer }
            );
            imageMessage = media.imageMessage;
        } catch {}
    }

    const interactiveMsg = proto.Message.InteractiveMessage.create({
        body: proto.Message.InteractiveMessage.Body.create({ text: bodyText }),
        footer: proto.Message.InteractiveMessage.Footer.create({ text: footerText || '© VORTEX MD' }),
        ...(imageMessage
            ? {
                  header: proto.Message.InteractiveMessage.Header.create({
                      hasMediaAttachment: true,
                      imageMessage
                  })
              }
            : {}),
        nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({ buttons }),
        contextInfo: { mentionedJid: [chat] }
    });

    const fullMsg = generateWAMessageFromContent(
        chat,
        {
            viewOnceMessage: {
                message: {
                    messageContextInfo: {
                        deviceListMetadata: {},
                        deviceListMetadataVersion: 2
                    },
                    interactiveMessage: interactiveMsg
                }
            }
        },
        {
            userJid: socket.user.id,
            quoted: quotedMsg
        }
    );

    await socket.relayMessage(chat, fullMsg.message, {
        messageId: fullMsg.key.id,
        additionalNodes: [
            {
                tag: 'biz',
                attrs: {},
                content: [
                    {
                        tag: 'interactive',
                        attrs: { type: 'native_flow', v: '1' },
                        content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
                    }
                ]
            }
        ]
    });

    return fullMsg.key.id;
}

function parseButtonReply(reply, targetMsgId) {
    const message =
        reply.message?.ephemeralMessage?.message ||
        reply.message?.deviceSentMessage?.message ||
        reply.message;
    if (!message) return '';

    if (message.interactiveResponseMessage?.nativeFlowResponseMessage) {
        const stanzaId = message.interactiveResponseMessage.contextInfo?.stanzaId;
        if (!stanzaId || stanzaId === targetMsgId) {
            try {
                const params = JSON.parse(
                    message.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson
                );
                return String(params.id || params.rowId || '').trim();
            } catch {}
        }
    }

    if (message.templateButtonReplyMessage) {
        const stanzaId = message.templateButtonReplyMessage.contextInfo?.stanzaId;
        if (!stanzaId || stanzaId === targetMsgId) {
            return String(message.templateButtonReplyMessage.selectedId || '').trim();
        }
    }

    if (message.buttonsResponseMessage) {
        const stanzaId = message.buttonsResponseMessage.contextInfo?.stanzaId;
        if (!stanzaId || stanzaId === targetMsgId) {
            return String(message.buttonsResponseMessage.selectedButtonId || '').trim();
        }
    }

    if (message.extendedTextMessage?.contextInfo?.stanzaId === targetMsgId) {
        return String(message.conversation || message.extendedTextMessage?.text || '').trim();
    }

    return '';
}

// ── 7. Plugin Export ──
module.exports = {
    command: ['animexin', 'donghua', 'xinstop', 'xinclear'],
    description: 'Search & Download Donghua/Anime from AnimeXin with Buttons, Memory & All-Episodes Auto Queue',

    handler: async ({ socket, msg, sender, from, args, prefix, command }) => {
        const chat = sender || from || msg.key.remoteJid;

        // ── Stop Running All-Episodes Batch ──
        if (command === 'xinstop') {
            const job = activeBatches.get(chat);
            if (!job) {
                return await socket.sendMessage(
                    chat,
                    { text: 'ℹ️ *No active AnimeXin batch download in this chat.*' },
                    { quoted: msg }
                );
            }
            job.cancelled = true;
            return await socket.sendMessage(
                chat,
                { text: '🛑 *Stopping All-Episodes download after the current episode finishes...*' },
                { quoted: msg }
            );
        }

        // ── Clear Saved Memory for This Chat ──
        if (command === 'xinclear') {
            clearChatMemory(chat);
            return await socket.sendMessage(
                chat,
                { text: '🗑️ *AnimeXin download memory cleared for this chat!*' },
                { quoted: msg }
            );
        }

        try {
            const query = (args || []).join(' ').trim();

            if (!query) {
                return await socket.sendMessage(
                    chat,
                    {
                        image: { url: DEFAULT_THUMB },
                        caption:
                            `╭━━━〔 *A N I M E X I N  D L* 〕━━━┈\n` +
                            `┃\n` +
                            `┃ 🎬 *Search:* ${prefix}${command} <anime name>\n` +
                            `┃ 🛑 *Stop All-Ep:* ${prefix}xinstop\n` +
                            `┃ 🗑️ *Clear Memory:* ${prefix}xinclear\n` +
                            `┃\n` +
                            `┃ *Example:*\n` +
                            `┃ ${prefix}${command} Soul Land\n` +
                            `┃\n` +
                            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                            `> *© VORTEX MD*`
                    },
                    { quoted: msg }
                );
            }

            await socket.sendMessage(chat, { react: { text: '🔍', key: msg.key } });

            let results;
            try {
                results = await searchAnimeXin(query);
            } catch (err) {
                await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(
                    chat,
                    { text: `❌ *Search Error:*\n${err.message}` },
                    { quoted: msg }
                );
            }

            if (!results || results.length === 0) {
                await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(
                    chat,
                    { text: `❌ *No results found for:* ${query}` },
                    { quoted: msg }
                );
            }

            const top = results.slice(0, 15);
            const searchCaption =
                `╭━━━〔 *A N I M E X I N  S E A R C H* 〕━━━┈\n` +
                `┃\n` +
                `┃ 🔍 *Query:* ${query}\n` +
                `┃ 📊 *Found:* ${top.length} Anime\n` +
                `┃\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                `👇 *Click the button below to select an anime*`;

            const searchMsgId = await sendInteractiveCard(socket, chat, msg, {
                imageUrl: top[0].thumb || DEFAULT_THUMB,
                bodyText: searchCaption,
                footerText: '© VORTEX MD',
                buttons: [
                    {
                        name: 'single_select',
                        buttonParamsJson: JSON.stringify({
                            title: '🎬 Select Anime',
                            sections: [
                                {
                                    title: `SEARCH RESULTS (${top.length})`,
                                    rows: top.map((r, i) => ({
                                        title: `${i + 1}. ${r.title.slice(0, 48)}`,
                                        description: `🏷️ ${r.type} | 📌 ${r.status}`,
                                        id: `xin_anime_${i}`
                                    }))
                                }
                            ]
                        })
                    }
                ]
            });

            await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });

            // ── 2. Anime Selection Handler ──
            const searchHandler = async ({ messages }) => {
                const reply = messages?.[0];
                if (!reply?.message || reply.key?.remoteJid !== chat) return;

                const selected = parseButtonReply(reply, searchMsgId);
                if (!selected) return;

                let selIdx = -1;
                const btnMatch = selected.match(/^xin_anime_(\d+)$/);
                if (btnMatch) selIdx = parseInt(btnMatch[1], 10);
                else if (/^\d+$/.test(selected)) selIdx = parseInt(selected, 10) - 1;

                if (selIdx < 0 || selIdx >= top.length) return;

                socket.ev.off('messages.upsert', searchHandler);
                const selectedAnime = top[selIdx];

                await socket.sendMessage(chat, { react: { text: '⏳', key: reply.key } });

                let seriesData;
                try {
                    seriesData = await getAnimeDetails(selectedAnime.url);
                } catch (err) {
                    await socket.sendMessage(chat, { react: { text: '❌', key: reply.key } });
                    return await socket.sendMessage(
                        chat,
                        { text: `❌ *Failed to fetch episodes!*\n${err.message}` },
                        { quoted: reply }
                    );
                }

                if (!seriesData.episodes || seriesData.episodes.length === 0) {
                    await socket.sendMessage(chat, { react: { text: '❌', key: reply.key } });
                    return await socket.sendMessage(
                        chat,
                        { text: '❌ *No episodes found for this series!*' },
                        { quoted: reply }
                    );
                }

                const allEpisodes = seriesData.episodes;
                const menuEpisodes = allEpisodes.slice(0, MAX_EPISODES_IN_MENU);
                const progress = getSeriesProgress(chat, selectedAnime.url);
                const completedSet = new Set(progress.completed || []);
                const nextResumeIndex =
                    progress.lastEpIndex >= 0 && progress.lastEpIndex + 1 < allEpisodes.length
                        ? progress.lastEpIndex + 1
                        : 0;

                const epSections = [];
                const chunkSize = 25;

                for (let start = 0; start < menuEpisodes.length; start += chunkSize) {
                    const slice = menuEpisodes.slice(start, start + chunkSize);
                    epSections.push({
                        title: `EPISODES ${start + 1} - ${start + slice.length}`,
                        rows: slice.map((ep, offset) => {
                            const epIndex = start + offset;
                            const doneMark = completedSet.has(epIndex) ? '✅ ' : '';
                            return {
                                title: `${doneMark}${ep.title}`.slice(0, 50),
                                description: completedSet.has(epIndex)
                                    ? `Episode #${epIndex + 1} • Downloaded`
                                    : `Episode #${epIndex + 1}`,
                                id: `xin_ep_${epIndex}`
                            };
                        })
                    });
                }

                const memoryNote =
                    completedSet.size > 0
                        ? `┃ 🧠 *Memory:* ${completedSet.size}/${allEpisodes.length} downloaded\n`
                        : '';

                const epCaption =
                    `╭━━━〔 *E P I S O D E S  L I S T* 〕━━━┈\n` +
                    `┃\n` +
                    `┃ 🎬 *Anime:* ${seriesData.title}\n` +
                    `┃ 📌 *Total Episodes:* ${allEpisodes.length}\n` +
                    `${memoryNote}` +
                    `┃\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                    `👇 *Select a single episode or download all automatically*\n` +
                    `_(Use \`${prefix}xinstop\` anytime to stop All-Episodes)_`;

                const allBtnText =
                    nextResumeIndex > 0
                        ? `▶️ Resume All (Ep ${nextResumeIndex + 1}-${allEpisodes.length})`
                        : `📦 All Episodes (1-${allEpisodes.length})`;

                const epMsgId = await sendInteractiveCard(socket, chat, reply, {
                    imageUrl: seriesData.thumb || selectedAnime.thumb || DEFAULT_THUMB,
                    bodyText: epCaption,
                    footerText: '© VORTEX MD',
                    buttons: [
                        {
                            name: 'single_select',
                            buttonParamsJson: JSON.stringify({
                                title: '📺 Select Episode',
                                sections: epSections
                            })
                        },
                        {
                            name: 'quick_reply',
                            buttonParamsJson: JSON.stringify({
                                display_text: allBtnText,
                                id: 'xin_ep_all'
                            })
                        }
                    ]
                });

                await socket.sendMessage(chat, { react: { text: '✅', key: reply.key } });

                // ── 3. Episode Selection & All-Episodes Auto Queue Handler ──
                // Stays active for 15 minutes so user can pick multiple episodes without re-searching
                const epHandler = async ({ messages: epMsgs }) => {
                    const epReply = epMsgs?.[0];
                    if (!epReply?.message || epReply.key?.remoteJid !== chat) return;

                    const epChoice = parseButtonReply(epReply, epMsgId);
                    if (!epChoice) return;

                    // ── A. ALL EPISODES AUTO SEQUENTIAL MODE ──
                    if (epChoice === 'xin_ep_all' || epChoice.toLowerCase() === 'all') {
                        if (activeBatches.has(chat)) {
                            return await socket.sendMessage(
                                chat,
                                { text: `⚠️ *An All-Episodes download is already running!*\nUse \`${prefix}xinstop\` to cancel it first.` },
                                { quoted: epReply }
                            );
                        }

                        const currentProgress = getSeriesProgress(chat, selectedAnime.url);
                        const alreadyDone = new Set(currentProgress.completed || []);
                        const startIdx =
                            currentProgress.lastEpIndex >= 0 && currentProgress.lastEpIndex + 1 < allEpisodes.length
                                ? currentProgress.lastEpIndex + 1
                                : 0;

                        const jobState = { cancelled: false };
                        activeBatches.set(chat, jobState);

                        await socket.sendMessage(chat, { react: { text: '📦', key: epReply.key } });
                        await socket.sendMessage(
                            chat,
                            {
                                text:
                                    `📦 *All-Episodes Auto Queue Started!*\n\n` +
                                    `🎬 *Anime:* ${seriesData.title}\n` +
                                    `▶️ *Starting from:* Episode ${startIdx + 1} / ${allEpisodes.length}\n` +
                                    `🛑 *Stop anytime:* \`${prefix}xinstop\``
                            },
                            { quoted: epReply }
                        );

                        let sentCount = 0;
                        let failedCount = 0;

                        try {
                            for (let i = startIdx; i < allEpisodes.length; i++) {
                                if (jobState.cancelled) {
                                    await socket.sendMessage(
                                        chat,
                                        { text: `🛑 *All-Episodes Queue Stopped!*\n✅ Sent: ${sentCount} | ❌ Failed: ${failedCount}\n_Progress saved to memory._` },
                                        { quoted: epReply }
                                    );
                                    break;
                                }

                                // Skip already downloaded episodes from memory
                                if (alreadyDone.has(i)) continue;

                                const ep = allEpisodes[i];
                                try {
                                    await processSingleEpisode({
                                        socket,
                                        chat,
                                        quotedMsg: epReply,
                                        seriesUrl: selectedAnime.url,
                                        seriesTitle: seriesData.title,
                                        episode: ep,
                                        epIndex: i,
                                        batchLabel: `${i + 1}/${allEpisodes.length}`
                                    });
                                    sentCount++;
                                } catch (epErr) {
                                    failedCount++;
                                    console.error(`[ANIMEXIN BATCH EP ${i + 1} ERROR]`, epErr.message);
                                }

                                // Short pause before starting next episode
                                if (i < allEpisodes.length - 1 && !jobState.cancelled) {
                                    await new Promise((res) => setTimeout(res, 3000));
                                }
                            }

                            if (!jobState.cancelled) {
                                await socket.sendMessage(chat, { react: { text: '✅', key: epReply.key } });
                                await socket.sendMessage(
                                    chat,
                                    {
                                        text:
                                            `🎉 *All-Episodes Queue Finished!*\n\n` +
                                            `🎬 *Anime:* ${seriesData.title}\n` +
                                            `✅ *Sent:* ${sentCount}\n` +
                                            `❌ *Failed:* ${failedCount}`
                                    },
                                    { quoted: epReply }
                                );
                            }
                        } finally {
                            activeBatches.delete(chat);
                        }
                        return;
                    }

                    // ── B. SINGLE EPISODE MODE ──
                    let epIdx = -1;
                    const epBtnMatch = epChoice.match(/^xin_ep_(\d+)$/);
                    if (epBtnMatch) epIdx = parseInt(epBtnMatch[1], 10);
                    else if (/^\d+$/.test(epChoice)) epIdx = parseInt(epChoice, 10) - 1;

                    if (epIdx < 0 || epIdx >= menuEpisodes.length) return;

                    const selectedEp = menuEpisodes[epIdx];
                    await socket.sendMessage(chat, { react: { text: '⬇️', key: epReply.key } });

                    try {
                        await processSingleEpisode({
                            socket,
                            chat,
                            quotedMsg: epReply,
                            seriesUrl: selectedAnime.url,
                            seriesTitle: seriesData.title,
                            episode: selectedEp,
                            epIndex: epIdx
                        });
                        await socket.sendMessage(chat, { react: { text: '✅', key: epReply.key } });
                    } catch (e) {
                        console.error('[ANIMEXIN SINGLE EP ERROR]', e.message);
                        await socket.sendMessage(chat, { react: { text: '❌', key: epReply.key } });
                    }
                };

                socket.ev.on('messages.upsert', epHandler);
                setTimeout(() => socket.ev.off('messages.upsert', epHandler), 15 * 60 * 1000);
            };

            socket.ev.on('messages.upsert', searchHandler);
            setTimeout(() => socket.ev.off('messages.upsert', searchHandler), 10 * 60 * 1000);
        } catch (err) {
            console.error('AnimeXin plugin error:', err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                chat,
                { text: `❌ *System Error:* ${err.message}` },
                { quoted: msg }
            );
        }
    }
};
