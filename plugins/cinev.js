'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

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
const { generateWAMessageFromContent, proto, prepareWAMessageMedia } = baileys;

const BASE = 'https://aged-sun-ebf6.nethminapansilu32.workers.dev';
const FALLBACK_THUMB = 'https://files.catbox.moe/jcx2qo.jpg';
const TEMP_DIR = path.join(__dirname, 'temp_cineverse');
const MAX_RESULTS = 15;
const CATALOG_TTL_MS = 10 * 60 * 1000; // 10 minutes cache
const MAX_DOWNLOAD_BYTES = 1800 * 1024 * 1024; // 1.8GB cap (WhatsApp document limit ~2GB)

if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
}

const HEADERS = {
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    Accept: 'text/html,application/json,application/xhtml+xml,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,si;q=0.8',
    Referer: BASE + '/'
};

let catalogCache = { data: null, loadedAt: 0 };

// ── Formatting Helpers ──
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

// ── 1. CineVerse Scraper Core ──
async function fetchText(url, opts = {}) {
    const res = await fetch(url, {
        ...opts,
        headers: { ...HEADERS, ...(opts.headers || {}) },
        redirect: opts.redirect || 'follow',
        signal: opts.signal || AbortSignal.timeout(25000)
    });
    const text = await res.text();
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
    }
    if (text.includes('Attention Required') || text.includes('cf-error-details')) {
        throw new Error('Cloudflare blocked this request.');
    }
    return { res, text };
}

async function fetchJSON(url) {
    const { text } = await fetchText(url);
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`Invalid JSON from ${url}`);
    }
}

async function loadCatalog(force = false) {
    if (!force && catalogCache.data && Date.now() - catalogCache.loadedAt < CATALOG_TTL_MS) {
        return catalogCache.data;
    }

    const [movies, series] = await Promise.all([
        fetchJSON(`${BASE}/movies.json`),
        fetchJSON(`${BASE}/series.json`)
    ]);

    const m = (movies.data || movies || []).map((x) => ({
        ...x,
        _kind: 'movie'
    }));
    const s = (series.data || series || []).map((x) => ({
        ...x,
        _kind: 'series',
        isSeries: true
    }));

    const combined = [...m, ...s];
    catalogCache = { data: combined, loadedAt: Date.now() };
    return combined;
}

function normalize(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9\u0d80-\u0dff\s]/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function searchCatalog(catalog, query) {
    const q = normalize(query);
    if (!q) return [];
    const terms = q.split(' ').filter(Boolean);

    return catalog
        .map((item) => {
            const hay = normalize(
                [
                    item.title,
                    item.sinName,
                    item.year,
                    (item.tags || []).join(' '),
                    item.cast,
                    item.language,
                    item._id,
                    String(item.tmdbId || '')
                ].join(' ')
            );
            let score = 0;
            if (hay.includes(q)) score += 50;
            for (const t of terms) {
                if (hay.includes(t)) score += 10;
            }
            if (normalize(item.title).startsWith(q)) score += 20;
            return { item, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.item);
}

async function getTicket(id, type, route = 'download', dl = 'direct', s = '', e = '') {
    let url = `${BASE}/router.php?api_action=get_ticket&r=${route}&id=${encodeURIComponent(
        id
    )}&type=${type}&dl=${dl}`;
    if (s !== '' && e !== '') url += `&s=${encodeURIComponent(s)}&e=${encodeURIComponent(e)}`;
    const data = await fetchJSON(url);
    if (data.status !== 'ok' || !data.url) {
        throw new Error(`Ticket failed: ${data.message || JSON.stringify(data).slice(0, 120)}`);
    }
    return data.url.startsWith('http') ? data.url : BASE + data.url;
}

function parseVault(html) {
    const m = html.match(/vaultBundleB64\s*=\s*['"]([^'"]+)['"]/);
    if (!m || !m[1]) {
        const m2 = html.match(/vaultB64\s*=\s*['"]([^'"]+)['"]/);
        if (m2 && m2[1]) {
            try {
                return { d: Buffer.from(m2[1], 'base64').toString('utf8') };
            } catch {
                return null;
            }
        }
        return null;
    }
    try {
        return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
    } catch (e) {
        throw new Error('Failed to decode vault: ' + e.message);
    }
}

async function getDownloadDetails(item, opts = {}) {
    const type =
        opts.type ||
        (item.isSeries || item._kind === 'series' || item.mediaType === 'tv' ? 'series' : 'movie');
    const id = item._id;
    const season = opts.s || opts.season || '';
    const episode = opts.e || opts.episode || '';

    const details = {
        id,
        type,
        title: item.title,
        sinName: item.sinName || null,
        year: item.year || null,
        tmdbId: item.tmdbId || null,
        imdbRating: item.imdbRating || null,
        language: item.language || null,
        tags: item.tags || [],
        cast: item.cast || null,
        quality: item.quality || null,
        dataUsage: item.dataUsage || null,
        poster: item.posterImage || item.poster || null,
        description: item.description || null,
        downloads: {},
        telegram: {},
        sizes: {},
        season,
        episode
    };

    try {
        const ticketUrl = await getTicket(id, type, 'download', 'direct', season, episode);
        const { text } = await fetchText(ticketUrl);
        const vault = parseVault(text);
        if (!vault) throw new Error('No vault on download page.');

        details.downloads = vault.dl_qualities || {};
        if (vault.d && !details.downloads.default) {
            details.downloads.default = vault.d;
        }
        details.sizes = vault.sizes || {};
        details.telegram = vault.tg_qualities || {};
        if (vault.tg_url) details.telegram.default = vault.tg_url;
        if (vault.tg_bot) details.tg_bot = vault.tg_bot;
    } catch (e) {
        details.directError = e.message;
    }

    if (!Object.keys(details.telegram).length) {
        try {
            const ticketUrl = await getTicket(id, type, 'download', 'telegram', season, episode);
            const { text } = await fetchText(ticketUrl);
            const vault = parseVault(text);
            if (vault) {
                details.telegram = vault.tg_qualities || {};
                if (vault.tg_url) details.telegram.default = vault.tg_url;
                if (vault.tg_bot) details.tg_bot = vault.tg_bot;
                if (!Object.keys(details.sizes).length) details.sizes = vault.sizes || {};
            }
        } catch (e) {
            details.telegramError = e.message;
        }
    }

    return details;
}

// Extract episodes if present in series.json item
function extractSeriesEpisodes(item) {
    const eps = [];
    if (Array.isArray(item.seasons)) {
        for (const sea of item.seasons) {
            const sNum = sea.season || sea.seasonNumber || sea.number || 1;
            const epList = sea.episodes || [];
            if (Array.isArray(epList)) {
                epList.forEach((ep, idx) => {
                    const eNum = ep.episode || ep.episodeNumber || ep.number || idx + 1;
                    eps.push({
                        s: String(sNum),
                        e: String(eNum),
                        label: `S${String(sNum).padStart(2, '0')}E${String(eNum).padStart(2, '0')}${ep.title ? ` - ${ep.title}` : ''}`
                    });
                });
            }
        }
    } else if (item.seasons && typeof item.seasons === 'object') {
        for (const [sKey, val] of Object.entries(item.seasons)) {
            const sNum = String(sKey).replace(/[^0-9]/g, '') || '1';
            const epList = Array.isArray(val) ? val : val?.episodes || [];
            epList.forEach((ep, idx) => {
                const eNum = ep?.episode || ep?.number || idx + 1;
                eps.push({
                    s: sNum,
                    e: String(eNum),
                    label: `S${sNum.padStart(2, '0')}E${String(eNum).padStart(2, '0')}${ep?.title ? ` - ${ep.title}` : ''}`
                });
            });
        }
    }
    return eps;
}

// ── 2. Streaming Downloader with Live Progress ──
async function downloadDirectFile(url, destPath, onProgress) {
    const res = await fetch(url, {
        headers: {
            'User-Agent': HEADERS['User-Agent'],
            Referer: BASE + '/'
        },
        redirect: 'follow'
    });

    if (!res.ok) {
        throw new Error(`Download server returned HTTP ${res.status}`);
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) {
        throw new Error('NOT_DIRECT_FILE');
    }

    const totalBytes = parseInt(res.headers.get('content-length') || '0', 10);
    if (totalBytes > MAX_DOWNLOAD_BYTES) {
        throw new Error(`File size (${formatBytes(totalBytes)}) exceeds the 1.8 GB limit.`);
    }

    // Try extracting filename from Content-Disposition or URL
    let detectedName = null;
    const cd = res.headers.get('content-disposition') || '';
    const cdMatch = cd.match(/filename\*?=(?:UTF-8''|")?([^";\n]+)/i);
    if (cdMatch) {
        detectedName = decodeURIComponent(cdMatch[1].replace(/"/g, '').trim());
    } else {
        try {
            const urlPath = new URL(res.url).pathname;
            const lastSeg = urlPath.split('/').pop();
            if (lastSeg && /\.(mp4|mkv|avi|webm)$/i.test(lastSeg)) {
                detectedName = decodeURIComponent(lastSeg);
            }
        } catch {}
    }

    const writer = fs.createWriteStream(destPath);
    const reader = res.body.getReader();

    let downloadedBytes = 0;
    let lastEmit = 0;
    let lastBytes = 0;
    const startTime = Date.now();

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            downloadedBytes += value.length;
            if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
                throw new Error('File exceeded 1.8 GB limit.');
            }

            if (!writer.write(value)) {
                await new Promise((resolve) => writer.once('drain', resolve));
            }

            const now = Date.now();
            if (onProgress && now - lastEmit >= 2000) {
                const deltaSec = (now - (lastEmit || startTime)) / 1000 || 1;
                const speedBps = (downloadedBytes - lastBytes) / deltaSec;
                const percent = totalBytes > 0 ? Math.min(99, (downloadedBytes / totalBytes) * 100) : 0;
                lastEmit = now;
                lastBytes = downloadedBytes;
                onProgress({ downloadedBytes, totalBytes, percent, speedBps });
            }
        }

        await new Promise((resolve, reject) => {
            writer.end();
            writer.on('finish', resolve);
            writer.on('error', reject);
        });
    } catch (err) {
        writer.destroy();
        if (fs.existsSync(destPath)) {
            try { fs.unlinkSync(destPath); } catch {}
        }
        throw err;
    }

    const stats = fs.statSync(destPath);
    if (stats.size < 50 * 1024) {
        fs.unlinkSync(destPath);
        throw new Error('Downloaded file is too small or corrupted.');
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

    return {
        size: stats.size,
        contentType,
        detectedName
    };
}

// ── 3. Interactive Card & Reply Parser ──
async function sendInteractiveCard(socket, chat, quotedMsg, { imageUrl, bodyText, footerText, buttons }) {
    let imageMessage = null;
    try {
        const media = await prepareWAMessageMedia(
            { image: { url: imageUrl || FALLBACK_THUMB } },
            { upload: socket.waUploadToServer }
        );
        imageMessage = media.imageMessage;
    } catch {
        try {
            const media = await prepareWAMessageMedia(
                { image: { url: FALLBACK_THUMB } },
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

// ── 4. Show Quality & Download Menu + Live Progress Handler ──
async function openDownloadMenu(socket, chat, quotedMsg, details) {
    const dlEntries = Object.entries(details.downloads || {}).filter(([, v]) => Boolean(v));
    const tgEntries = Object.entries(details.telegram || {}).filter(([, v]) => Boolean(v));

    // Prefer named qualities over "default" if named ones exist
    const namedDl = dlEntries.filter(([k]) => k !== 'default');
    const finalDlList = namedDl.length ? namedDl : dlEntries;

    const epTag =
        details.season && details.episode
            ? ` (S${String(details.season).padStart(2, '0')}E${String(details.episode).padStart(2, '0')})`
            : '';

    let tgSection = '';
    if (tgEntries.length) {
        const tgLines = tgEntries
            .slice(0, 4)
            .map(([q, url]) => `┃ ✈️ *${q.toUpperCase()}:* ${url}`)
            .join('\n');
        tgSection = `┃\n┃ *Telegram Links:*\n${tgLines}\n`;
    }

    const infoBody =
        `╭━━━〔 *C I N E V E R S E  L K* 〕━━━┈\n` +
        `┃\n` +
        `┃ 🎬 *Title:* ${details.title}${epTag}${details.year ? ` (${details.year})` : ''}\n` +
        (details.sinName ? `┃ 🇱🇰 *Sinhala:* ${details.sinName}\n` : '') +
        `┃ ⭐ *IMDb:* ${details.imdbRating || 'N/A'} | 🗣️ ${details.language || 'N/A'}\n` +
        `┃ 🏷️ *Type:* ${details.type.toUpperCase()}\n` +
        (details.tags?.length ? `┃ 🎭 *Tags:* ${details.tags.slice(0, 5).join(', ')}\n` : '') +
        tgSection +
        `┃\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
        (finalDlList.length
            ? `👇 *Select Quality & Format below to download*`
            : `❌ *No direct download links found.*${details.directError ? `\n_${details.directError}_` : ''}`);

    if (!finalDlList.length) {
        await socket.sendMessage(chat, { react: { text: '⚠️', key: quotedMsg.key } });
        return await socket.sendMessage(
            chat,
            {
                image: { url: details.poster || FALLBACK_THUMB },
                caption: infoBody
            },
            { quoted: quotedMsg }
        );
    }

    const buildRows = (mode) =>
        finalDlList.map(([q, url], idx) => {
            const size = details.sizes?.[q] || details.sizes?.[q.toUpperCase()] || '';
            return {
                title: `${q.toUpperCase()} ${mode === 'vid' ? 'Video' : 'Document'}`,
                description: size ? `📦 Size: ${size}` : `Direct ${mode === 'vid' ? 'Video' : 'Document'} download`,
                id: `cv_dl_${mode}_${idx}`
            };
        });

    const dlMenuMsgId = await sendInteractiveCard(socket, chat, quotedMsg, {
        imageUrl: details.poster || FALLBACK_THUMB,
        bodyText: infoBody,
        footerText: '© POWERED BY VORTEX MD',
        buttons: [
            {
                name: 'single_select',
                buttonParamsJson: JSON.stringify({
                    title: '📁 Download Document',
                    sections: [{ title: 'SELECT DOCUMENT QUALITY', rows: buildRows('doc') }]
                })
            },
            {
                name: 'single_select',
                buttonParamsJson: JSON.stringify({
                    title: '🎥 Download Video',
                    sections: [{ title: 'SELECT VIDEO QUALITY', rows: buildRows('vid') }]
                })
            }
        ]
    });

    await socket.sendMessage(chat, { react: { text: '✅', key: quotedMsg.key } });

    const dlHandler = async (dlData) => {
        const dlReply = dlData.messages?.[0];
        if (!dlReply?.message || dlReply.key?.remoteJid !== chat) return;

        const choice = parseButtonReply(dlReply, dlMenuMsgId);
        const match = choice.match(/^cv_dl_(doc|vid)_(\d+)$/);
        if (!match) return;

        const isVideo = match[1] === 'vid';
        const qIdx = parseInt(match[2], 10);
        const entry = finalDlList[qIdx];
        if (!entry) return;

        socket.ev.off('messages.upsert', dlHandler);

        const [quality, dlUrl] = entry;
        const sizeHint = details.sizes?.[quality] || details.sizes?.[quality.toUpperCase()] || '';
        const safeBase =
            `${details.title}${epTag}_${quality}`
                .replace(/[^a-zA-Z0-9\s._-]/g, '')
                .trim()
                .replace(/\s+/g, '_')
                .slice(0, 70) || `cineverse_${details.id}`;

        const tempFilePath = path.join(TEMP_DIR, `${crypto.randomBytes(4).toString('hex')}_${safeBase}.mp4`);
        let progressMsg = null;
        let uploadTimer = null;

        const updateProgress = async (text) => {
            try {
                if (!progressMsg) {
                    progressMsg = await socket.sendMessage(chat, { text }, { quoted: dlReply });
                } else {
                    await socket.sendMessage(chat, { text, edit: progressMsg.key });
                }
            } catch {}
        };

        await socket.sendMessage(chat, { react: { text: '⬇️', key: dlReply.key } });

        try {
            await updateProgress(
                `╭━━━〔 *D O W N L O A D I N G* 〕━━━┈\n` +
                `┃\n` +
                `┃ 🎬 *Title:* ${details.title}${epTag}\n` +
                `┃ 🎞️ *Quality:* ${quality.toUpperCase()}${sizeHint ? ` (${sizeHint})` : ''}\n` +
                `┃ 📊 *Progress:* [░░░░░░░░░░░░] 0%\n` +
                `┃ ⚡ *Speed:* Connecting...\n` +
                `┃ 📦 *Size:* 0 B / ${sizeHint || '...'}\n` +
                `┃\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈`
            );

            const dlRes = await downloadDirectFile(
                dlUrl,
                tempFilePath,
                ({ downloadedBytes, totalBytes, percent, speedBps }) => {
                    const bar = buildProgressBar(percent);
                    const pctText = totalBytes > 0 ? `${percent.toFixed(1)}%` : '...';
                    const sizeText =
                        totalBytes > 0
                            ? `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`
                            : formatBytes(downloadedBytes);
                    const speedText = `${formatBytes(speedBps)}/s`;

                    updateProgress(
                        `╭━━━〔 *D O W N L O A D I N G* 〕━━━┈\n` +
                        `┃\n` +
                        `┃ 🎬 *Title:* ${details.title}${epTag}\n` +
                        `┃ 🎞️ *Quality:* ${quality.toUpperCase()}\n` +
                        `┃ 📊 *Progress:* [${bar}] ${pctText}\n` +
                        `┃ ⚡ *Speed:* ${speedText}\n` +
                        `┃ 📦 *Size:* ${sizeText}\n` +
                        `┃\n` +
                        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈`
                    );
                }
            );

            const finalName = dlRes.detectedName || `${safeBase}.mp4`;
            const mimetype = finalName.toLowerCase().endsWith('.mkv') ? 'video/x-matroska' : 'video/mp4';

            // ── Uploading Stage with Live Elapsed Counter ──
            await socket.sendMessage(chat, { react: { text: '📤', key: dlReply.key } });
            const uploadStart = Date.now();
            let dots = 0;

            const renderUpload = () => {
                const elapsed = Math.floor((Date.now() - uploadStart) / 1000);
                const barFrames = [
                    '███░░░░░░░░░',
                    '░░███░░░░░░░',
                    '░░░░███░░░░░',
                    '░░░░░░███░░░',
                    '░░░░░░░░███░',
                    '░░░░░░░░░███'
                ];
                const frame = barFrames[dots++ % barFrames.length];
                updateProgress(
                    `╭━━━〔 *U P L O A D I N G* 〕━━━┈\n` +
                    `┃\n` +
                    `┃ 🎬 *Title:* ${details.title}${epTag}\n` +
                    `┃ 📄 *File:* ${finalName}\n` +
                    `┃ ✅ *Downloaded:* 100% (${formatBytes(dlRes.size)})\n` +
                    `┃ 📤 *Uploading:* [${frame}] ${elapsed}s\n` +
                    `┃\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈`
                );
            };

            renderUpload();
            uploadTimer = setInterval(renderUpload, 3000);

            const caption =
                `╭━━━〔 *C I N E V E R S E  L K* 〕━━━┈\n` +
                `┃\n` +
                `┃ 🎬 *Title:* ${details.title}${epTag}\n` +
                `┃ 🎞️ *Quality:* ${quality.toUpperCase()}\n` +
                `┃ 📦 *Size:* ${formatBytes(dlRes.size)}\n` +
                `┃ 📁 *Format:* ${isVideo ? 'Video' : 'Document'}\n` +
                `┃\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                `> *© Powered by VORTEX MD*`;

            if (isVideo) {
                await socket.sendMessage(
                    chat,
                    {
                        video: { url: tempFilePath },
                        mimetype: 'video/mp4',
                        caption
                    },
                    { quoted: dlReply }
                );
            } else {
                await socket.sendMessage(
                    chat,
                    {
                        document: { url: tempFilePath },
                        mimetype,
                        fileName: finalName,
                        caption
                    },
                    { quoted: dlReply }
                );
            }

            if (uploadTimer) clearInterval(uploadTimer);
            const uploadSec = Math.max(0.5, (Date.now() - uploadStart) / 1000);
            const uploadSpeed = `${formatBytes(dlRes.size / uploadSec)}/s`;

            await updateProgress(
                `╭━━━〔 *C O M P L E T E D* 〕━━━┈\n` +
                `┃\n` +
                `┃ 🎬 *Title:* ${details.title}${epTag}\n` +
                `┃ 📄 *File:* ${finalName}\n` +
                `┃ 📦 *Size:* ${formatBytes(dlRes.size)}\n` +
                `┃ 🚀 *Upload Speed:* ${uploadSpeed} (${uploadSec.toFixed(1)}s)\n` +
                `┃ ✅ *Status:* Sent successfully!\n` +
                `┃\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈`
            );

            await socket.sendMessage(chat, { react: { text: '✅', key: dlReply.key } });
        } catch (err) {
            if (uploadTimer) clearInterval(uploadTimer);
            console.error('[CINEVERSE DL ERROR]', err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: dlReply.key } });

            if (err.message === 'NOT_DIRECT_FILE') {
                await updateProgress(
                    `⚠️ *This link opens a web download page instead of a direct file.*\n\n` +
                    `🔗 *Direct Page Link (${quality.toUpperCase()}):*\n${dlUrl}`
                );
            } else {
                await updateProgress(
                    `❌ *Download Failed:* ${err.message}\n\n` +
                    `🔗 *Manual Link (${quality.toUpperCase()}):*\n${dlUrl}`
                );
            }
        } finally {
            if (uploadTimer) clearInterval(uploadTimer);
            if (fs.existsSync(tempFilePath)) {
                try { fs.unlinkSync(tempFilePath); } catch {}
            }
        }
    };

    socket.ev.on('messages.upsert', dlHandler);
    setTimeout(() => socket.ev.off('messages.upsert', dlHandler), 10 * 60 * 1000);
}

// ── 5. Plugin Export ──
module.exports = {
    command: ['cineverse', 'cv', 'cvm'],
    description: 'Search & Download Sinhala Subbed Movies/Series from CineVerse LK with Live Progress',

    handler: async ({ socket, msg, sender, from, args, prefix, command }) => {
        const chat = sender || from || msg.key.remoteJid;
        const query = (args || []).join(' ').trim();

        if (!query) {
            return await socket.sendMessage(
                chat,
                {
                    text:
                        `╭━━━〔 *C I N E V E R S E  L K* 〕━━━┈\n` +
                        `┃\n` +
                        `┃ 🎬 *Usage:* ${prefix}${command} <movie / series name>\n` +
                        `┃\n` +
                        `┃ *Examples:*\n` +
                        `┃ ${prefix}${command} Avatar\n` +
                        `┃ ${prefix}${command} Shawshank\n` +
                        `┃\n` +
                        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                        `> *© VORTEX MD*`
                },
                { quoted: msg }
            );
        }

        try {
            await socket.sendMessage(chat, { react: { text: '🔍', key: msg.key } });

            const catalog = await loadCatalog();
            const allResults = searchCatalog(catalog, query);

            if (!allResults.length) {
                await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(
                    chat,
                    { text: `❌ *No results found on CineVerse LK for:* "${query}"` },
                    { quoted: msg }
                );
            }

            const results = allResults.slice(0, MAX_RESULTS);
            const first = results[0];

            const searchBody =
                `╭━━━〔 *C I N E V E R S E  S E A R C H* 〕━━━┈\n` +
                `┃\n` +
                `┃ 🔍 *Query:* ${query}\n` +
                `┃ 📊 *Found:* ${allResults.length} result(s) (showing ${results.length})\n` +
                `┃\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                `👇 *Click the button below to choose a Movie or Series*`;

            const searchMsgId = await sendInteractiveCard(socket, chat, msg, {
                imageUrl: first.posterImage || first.poster || FALLBACK_THUMB,
                bodyText: searchBody,
                footerText: '© POWERED BY VORTEX MD',
                buttons: [
                    {
                        name: 'single_select',
                        buttonParamsJson: JSON.stringify({
                            title: '🎬 Select Movie / Series',
                            sections: [
                                {
                                    title: `RESULTS FOR "${query.toUpperCase()}"`,
                                    rows: results.map((item, i) => {
                                        const isSer = item.isSeries || item._kind === 'series';
                                        const tag = isSer ? 'SERIES' : 'MOVIE';
                                        const yr = item.year ? ` (${item.year})` : '';
                                        return {
                                            title: `${i + 1}. ${item.title}${yr}`.slice(0, 50),
                                            description: `[${tag}] ⭐ ${item.imdbRating || '-'} | ${item.quality || item.language || 'Sinhala Sub'}`,
                                            id: `cv_pick_${i}`
                                        };
                                    })
                                }
                            ]
                        })
                    }
                ]
            });

            await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });

            // ── Step 1 Listener: User picks a movie or series ──
            const pickHandler = async (msgData) => {
                const reply = msgData.messages?.[0];
                if (!reply?.message || reply.key?.remoteJid !== chat) return;

                const selected = parseButtonReply(reply, searchMsgId);
                if (!selected) return;

                let idx = -1;
                const btnMatch = selected.match(/^cv_pick_(\d+)$/);
                if (btnMatch) idx = parseInt(btnMatch[1], 10);
                else if (/^\d+$/.test(selected)) idx = parseInt(selected, 10) - 1;

                if (idx < 0 || idx >= results.length) return;

                socket.ev.off('messages.upsert', pickHandler);
                const chosen = results[idx];
                const isSeries = chosen.isSeries || chosen._kind === 'series' || chosen.mediaType === 'tv';

                await socket.sendMessage(chat, { react: { text: '⏳', key: reply.key } });

                try {
                    // ── Movie: go straight to download menu ──
                    if (!isSeries) {
                        const details = await getDownloadDetails(chosen);
                        return await openDownloadMenu(socket, chat, reply, details);
                    }

                    // ── Series: check if episode list exists in catalog ──
                    const seriesEps = extractSeriesEpisodes(chosen);
                    if (seriesEps.length > 0) {
                        const limited = seriesEps.slice(0, 100);
                        const sections = [];
                        for (let st = 0; st < limited.length; st += 25) {
                            const slice = limited.slice(st, st + 25);
                            sections.push({
                                title: `EPISODES ${st + 1} - ${st + slice.length}`,
                                rows: slice.map((ep, off) => ({
                                    title: ep.label.slice(0, 50),
                                    description: `Season ${ep.s} • Episode ${ep.e}`,
                                    id: `cv_ep_${st + off}`
                                }))
                            });
                        }

                        const epMenuId = await sendInteractiveCard(socket, chat, reply, {
                            imageUrl: chosen.posterImage || chosen.poster || FALLBACK_THUMB,
                            bodyText:
                                `╭━━━〔 *C I N E V E R S E  S E R I E S* 〕━━━┈\n` +
                                `┃\n` +
                                `┃ 📺 *Title:* ${chosen.title}${chosen.year ? ` (${chosen.year})` : ''}\n` +
                                `┃ 🎞️ *Episodes:* ${seriesEps.length}\n` +
                                `┃\n` +
                                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                                `👇 *Select an episode from the button below*`,
                            footerText: '© POWERED BY VORTEX MD',
                            buttons: [
                                {
                                    name: 'single_select',
                                    buttonParamsJson: JSON.stringify({
                                        title: '📺 Select Episode',
                                        sections
                                    })
                                }
                            ]
                        });

                        await socket.sendMessage(chat, { react: { text: '✅', key: reply.key } });

                        const epHandler = async (epData) => {
                            const epReply = epData.messages?.[0];
                            if (!epReply?.message || epReply.key?.remoteJid !== chat) return;
                            const epChoice = parseButtonReply(epReply, epMenuId);
                            const m = epChoice.match(/^cv_ep_(\d+)$/);
                            if (!m) return;

                            const epObj = limited[parseInt(m[1], 10)];
                            if (!epObj) return;

                            socket.ev.off('messages.upsert', epHandler);
                            await socket.sendMessage(chat, { react: { text: '⏳', key: epReply.key } });

                            try {
                                const details = await getDownloadDetails(chosen, { s: epObj.s, e: epObj.e });
                                await openDownloadMenu(socket, chat, epReply, details);
                            } catch (e) {
                                await socket.sendMessage(chat, { react: { text: '❌', key: epReply.key } });
                                await socket.sendMessage(
                                    chat,
                                    { text: `❌ *Failed to load episode:* ${e.message}` },
                                    { quoted: epReply }
                                );
                            }
                        };

                        socket.ev.on('messages.upsert', epHandler);
                        setTimeout(() => socket.ev.off('messages.upsert', epHandler), 10 * 60 * 1000);
                        return;
                    }

                    // ── Series fallback: ask user to reply with "Season Episode" (e.g. 1 2) ──
                    const promptMsg = await socket.sendMessage(
                        chat,
                        {
                            image: { url: chosen.posterImage || chosen.poster || FALLBACK_THUMB },
                            caption:
                                `╭━━━〔 *C I N E V E R S E  S E R I E S* 〕━━━┈\n` +
                                `┃\n` +
                                `┃ 📺 *Title:* ${chosen.title}${chosen.year ? ` (${chosen.year})` : ''}\n` +
                                `┃\n` +
                                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                                `💬 *Reply to this message with Season & Episode number*\n` +
                                `*Example:* \`1 1\` _(Season 1, Episode 1)_`
                        },
                        { quoted: reply }
                    );

                    const seHandler = async (seData) => {
                        const seReply = seData.messages?.[0];
                        if (!seReply?.message || seReply.key?.remoteJid !== chat) return;
                        const seText = parseButtonReply(seReply, promptMsg.key.id);
                        const m = seText.match(/^s?(\d+)\s*[e\s,:-]+\s*(\d+)$/i);
                        if (!m) return;

                        socket.ev.off('messages.upsert', seHandler);
                        await socket.sendMessage(chat, { react: { text: '⏳', key: seReply.key } });

                        try {
                            const details = await getDownloadDetails(chosen, { s: m[1], e: m[2] });
                            await openDownloadMenu(socket, chat, seReply, details);
                        } catch (e) {
                            await socket.sendMessage(chat, { react: { text: '❌', key: seReply.key } });
                            await socket.sendMessage(
                                chat,
                                { text: `❌ *Failed to fetch S${m[1]}E${m[2]}:* ${e.message}` },
                                { quoted: seReply }
                            );
                        }
                    };

                    socket.ev.on('messages.upsert', seHandler);
                    setTimeout(() => socket.ev.off('messages.upsert', seHandler), 5 * 60 * 1000);
                } catch (err) {
                    console.error('[CINEVERSE PICK ERROR]', err.message);
                    await socket.sendMessage(chat, { react: { text: '❌', key: reply.key } });
                    await socket.sendMessage(
                        chat,
                        { text: `❌ *Failed to load details:* ${err.message}` },
                        { quoted: reply }
                    );
                }
            };

            socket.ev.on('messages.upsert', pickHandler);
            setTimeout(() => socket.ev.off('messages.upsert', pickHandler), 10 * 60 * 1000);
        } catch (err) {
            console.error('[CINEVERSE PLUGIN ERROR]', err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                chat,
                { text: `❌ *Error:* ${err.message}` },
                { quoted: msg }
            );
        }
    }
};
