'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

let baileys;
try {
    baileys = require('baileys');
} catch {
    baileys = require('@dnuzi/baileys');
}
const { generateWAMessageFromContent, proto, prepareWAMessageMedia } = baileys;

const WEB = 'https://www.bilibili.tv/id';
const API = 'https://api.bilibili.tv';
const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FALLBACK_THUMB = 'https://files.catbox.moe/jcx2qo.jpg';
const MAX_SEARCH_RESULTS = 15;
const MAX_EPISODES_IN_MENU = 100;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024; // 200MB safety limit

const QUALITY_LABELS = {
    16: '360p',
    32: '480p',
    64: '720p',
    80: '1080p',
    112: '1080p HD',
    116: '1080p 60fps',
    120: '4K'
};

// ── Bstation (Bilibili.tv) Scraper Core ──
let cachedCookie = '';

async function getCookie() {
    if (cachedCookie) return cachedCookie;
    const res = await fetch(WEB, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(15000)
    });
    const setCookies = res.headers.getSetCookie
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie')].filter(Boolean);
    cachedCookie = setCookies.map((c) => c.split(';')[0]).join('; ');
    return cachedCookie;
}

async function apiGet(endpoint, params = {}) {
    const cookie = await getCookie();
    const qs = new URLSearchParams({ s_locale: 'id_ID', platform: 'web', ...params });
    const res = await fetch(`${API}${endpoint}?${qs}`, {
        headers: {
            'User-Agent': UA,
            Referer: 'https://www.bilibili.tv/',
            Origin: 'https://www.bilibili.tv',
            ...(cookie ? { Cookie: cookie } : {})
        },
        signal: AbortSignal.timeout(15000)
    });
    const json = await res.json();
    if (json.code !== 0) {
        cachedCookie = '';
        throw new Error(`Bstation API error ${json.code}: ${json.message}`);
    }
    return json.data;
}

async function searchBstation(keyword, pn = 1, ps = 20) {
    const data = await apiGet('/intl/gateway/web/v2/search_v2', {
        keyword,
        pn: String(pn),
        ps: String(ps)
    });
    const items = [];
    for (const mod of data?.modules || []) {
        for (const it of mod.items || []) {
            const id = it.season_id || it.aid || it.id;
            if (!id) continue;
            items.push({
                type: it.season_id ? 'ogv' : 'ugc',
                id: String(id),
                title: String(it.title || 'Untitled').replace(/<[^>]+>/g, '').trim(),
                cover: it.cover || null,
                duration: it.duration || null,
                view: it.view || null,
                author: it.author?.nickname || null
            });
        }
    }
    return items;
}

async function getEpisodes(seasonId) {
    const id = String(seasonId).match(/(\d+)/)?.[1] || String(seasonId);
    const epData = await apiGet('/intl/gateway/web/v2/ogv/play/episodes', { season_id: id });
    const list = [];
    for (const sec of epData?.sections || []) {
        for (const ep of sec.episodes || []) {
            list.push({
                episode_id: String(ep.episode_id),
                title: ep.title_display || ep.short_title_display || `Episode ${list.length + 1}`,
                cover: ep.cover || null,
                limit: ep.limit || null
            });
        }
    }
    return list;
}

async function getPlayUrl(id, { isOgv = false, qn = 64 } = {}) {
    const cleanId = String(id).match(/(\d+)/)?.[1] || String(id);
    const params = isOgv
        ? { ep_id: cleanId, qn: String(qn), type: '0', tf: '0' }
        : { aid: cleanId, qn: String(qn), type: '0', tf: '0' };
    const data = await apiGet('/intl/gateway/web/playurl', params);
    const p = data?.playurl || {};

    const videos = (p.video || [])
        .map((v) => ({
            quality: Number(v.video_resource?.quality || 0),
            bandwidth: v.video_resource?.bandwidth || 0,
            size: Number(v.video_resource?.size || 0),
            url: v.video_resource?.url || null,
            backup_url: v.video_resource?.backup_url || null
        }))
        .filter((v) => v.url);

    const audios = (p.audio_resource || [])
        .map((a) => ({
            quality: Number(a.quality || 0),
            bandwidth: a.bandwidth || 0,
            size: Number(a.size || 0),
            url: a.url || null
        }))
        .filter((a) => a.url);

    return {
        quality: p.quality,
        duration_ms: p.duration || 0,
        videos,
        audios
    };
}

async function fetchToFile(url, dest) {
    await execFileAsync(
        'curl',
        [
            '-sL', '-4', '--fail',
            '--max-time', '180',
            '-A', UA,
            '-H', 'Referer: https://www.bilibili.tv/',
            '-o', dest,
            url
        ],
        { maxBuffer: 1024 * 1024 }
    );
}

async function fetchBufferWithCurl(url) {
    const { stdout } = await execFileAsync(
        'curl',
        [
            '-sSL', '-4',
            '--max-time', '15',
            '-A', UA,
            '-H', 'Referer: https://www.bilibili.tv/',
            url
        ],
        { encoding: 'buffer', maxBuffer: 5 * 1024 * 1024 }
    );
    if (!stdout || stdout.length < 500) throw new Error('Empty image buffer');
    return stdout;
}

async function downloadAndMux(videoUrl, audioUrl, outPath) {
    const tag = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const tmpV = path.join(os.tmpdir(), `bili_${tag}.v.m4s`);
    const tmpA = path.join(os.tmpdir(), `bili_${tag}.a.m4s`);

    try {
        await fetchToFile(videoUrl, tmpV);
        const ffArgs = ['-y', '-i', tmpV];

        if (audioUrl) {
            await fetchToFile(audioUrl, tmpA);
            ffArgs.push('-i', tmpA, '-c', 'copy', '-movflags', '+faststart', outPath);
        } else {
            ffArgs.push('-c', 'copy', '-movflags', '+faststart', outPath);
        }

        await execFileAsync('ffmpeg', ffArgs, { timeout: 180000 });
        return outPath;
    } finally {
        for (const f of [tmpV, tmpA]) {
            if (fs.existsSync(f)) {
                try { fs.unlinkSync(f); } catch {}
            }
        }
    }
}

// ── Formatting Helpers ──
function formatDuration(ms) {
    if (!ms || ms <= 0) return 'N/A';
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function formatMB(bytes) {
    if (!bytes || bytes <= 0) return '';
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function qualityName(qn) {
    return QUALITY_LABELS[qn] || `${qn}p`;
}

// ── WhatsApp Interactive Card Helpers ──
async function sendInteractiveCard(socket, chat, quotedMsg, { imageUrl, bodyText, footerText, buttons }) {
    let imageMessage = null;
    try {
        const imgBuf = await fetchBufferWithCurl(imageUrl || FALLBACK_THUMB);
        const media = await prepareWAMessageMedia({ image: imgBuf }, { upload: socket.waUploadToServer });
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
        footer: proto.Message.InteractiveMessage.Footer.create({ text: footerText || '© POWERED BY VORTEX MD' }),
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

// ── Step 3: Show Download Quality & Format Menu ──
async function openDownloadMenu(socket, chat, quotedMsg, { id, isOgv, title, cover }) {
    const pl = await getPlayUrl(id, { isOgv, qn: 64 });
    if (!pl.videos.length) {
        throw new Error('No playable streams found (this episode may require VIP/region access).');
    }

    // Deduplicate qualities and sort low -> high
    const seen = new Set();
    const uniqueVideos = [];
    for (const v of pl.videos) {
        if (!seen.has(v.quality)) {
            seen.add(v.quality);
            uniqueVideos.push(v);
        }
    }
    uniqueVideos.sort((a, b) => a.quality - b.quality);

    const bestAudio = pl.audios[0] || null;
    const audioSize = bestAudio?.size || 0;
    const durationStr = formatDuration(pl.duration_ms);

    const buildRows = (prefixKey) =>
        uniqueVideos.map((v, i) => {
            const totalMB = formatMB(v.size + audioSize);
            return {
                title: `${qualityName(v.quality)} ${prefixKey === 'vid' ? 'Video' : 'Document'}`,
                description: totalMB ? `Size: ~${totalMB}` : `Stream quality ${qualityName(v.quality)}`,
                id: `bili_dl_${prefixKey}_${i}`
            };
        });

    const bodyText =
        `━━━[ 📺 𝘽𝙄𝙇𝙄𝘽𝙄𝙇𝙄 𝘿𝙊𝙒𝙉𝙇𝙊𝘼𝘿 📺 ]━━━╮\n\n` +
        `📌 *Title:* ${title}\n` +
        `⏱️ *Duration:* ${durationStr}\n` +
        `🎞️ *Available Qualities:* ${uniqueVideos.map((v) => qualityName(v.quality)).join(', ')}\n\n` +
        `👇 *Select a format and quality below:*\n` +
        `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

    const dlMenuMsgId = await sendInteractiveCard(socket, chat, quotedMsg, {
        imageUrl: cover || FALLBACK_THUMB,
        bodyText,
        footerText: '© POWERED BY VORTEX MD',
        buttons: [
            {
                name: 'single_select',
                buttonParamsJson: JSON.stringify({
                    title: '🎥 Download Video',
                    sections: [
                        {
                            title: 'SELECT VIDEO QUALITY',
                            rows: buildRows('vid')
                        }
                    ]
                })
            },
            {
                name: 'single_select',
                buttonParamsJson: JSON.stringify({
                    title: '📁 Download Document',
                    sections: [
                        {
                            title: 'SELECT DOCUMENT QUALITY',
                            rows: buildRows('doc')
                        }
                    ]
                })
            }
        ]
    });

    await socket.sendMessage(chat, { react: { text: '✅', key: quotedMsg.key } });

    const dlHandler = async (dlData) => {
        const dlReply = dlData.messages?.[0];
        if (!dlReply?.message || dlReply.key?.remoteJid !== chat) return;

        const choice = parseButtonReply(dlReply, dlMenuMsgId);
        const match = choice.match(/^bili_dl_(vid|doc)_(\d+)$/);
        if (!match) return;

        const isVideo = match[1] === 'vid';
        const qIdx = parseInt(match[2], 10);
        const selectedVideo = uniqueVideos[qIdx];
        if (!selectedVideo) return;

        socket.ev.off('messages.upsert', dlHandler);

        const qLabel = qualityName(selectedVideo.quality);
        const estBytes = (selectedVideo.size || 0) + audioSize;
        if (estBytes > MAX_DOWNLOAD_BYTES) {
            return await socket.sendMessage(
                chat,
                {
                    text: `⚠️ *File too large (${formatMB(estBytes)}).* Maximum supported size is 200 MB. Please choose a lower quality.`
                },
                { quoted: dlReply }
            );
        }

        await socket.sendMessage(chat, { react: { text: '⬇️', key: dlReply.key } });
        await socket.sendMessage(
            chat,
            { text: `⬇️ *Downloading ${qLabel} ${isVideo ? 'Video' : 'Document'}...*\n_Merging video & audio streams..._` },
            { quoted: dlReply }
        );

        const outPath = path.join(os.tmpdir(), `vortex_bili_${crypto.randomBytes(6).toString('hex')}.mp4`);

        try {
            await downloadAndMux(selectedVideo.url, bestAudio?.url || null, outPath);

            if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 10000) {
                throw new Error('Merged video file is empty or corrupted.');
            }

            const finalSize = fs.statSync(outPath).size;
            if (finalSize > MAX_DOWNLOAD_BYTES) {
                throw new Error(`Final file (${formatMB(finalSize)}) exceeds the 200 MB limit.`);
            }

            const safeName =
                title
                    .replace(/[^a-zA-Z0-9\s_-]/g, '')
                    .trim()
                    .replace(/\s+/g, '_')
                    .slice(0, 60) || `bilibili_${id}`;
            const fileName = `${safeName}_${qLabel}.mp4`;

            const caption =
                `📺 *VORTEX MD | Bilibili Downloader*\n\n` +
                `📌 *${title}*\n` +
                `🎞️ *Quality:* ${qLabel}\n` +
                `📦 *Size:* ${formatMB(finalSize)}\n` +
                `📁 *Format:* ${isVideo ? 'Video' : 'Document'}\n\n` +
                `> *Powered by VORTEX MD*`;

            if (isVideo) {
                await socket.sendMessage(
                    chat,
                    {
                        video: { url: outPath },
                        mimetype: 'video/mp4',
                        caption
                    },
                    { quoted: dlReply }
                );
            } else {
                await socket.sendMessage(
                    chat,
                    {
                        document: { url: outPath },
                        mimetype: 'video/mp4',
                        fileName,
                        caption
                    },
                    { quoted: dlReply }
                );
            }

            await socket.sendMessage(chat, { react: { text: '✅', key: dlReply.key } });
        } catch (err) {
            console.error('[BILIBILI DOWNLOAD ERROR]', err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: dlReply.key } });
            await socket.sendMessage(
                chat,
                { text: `❌ *Download Failed:* ${err.message}` },
                { quoted: dlReply }
            );
        } finally {
            if (fs.existsSync(outPath)) {
                try { fs.unlinkSync(outPath); } catch {}
            }
        }
    };

    socket.ev.on('messages.upsert', dlHandler);
    setTimeout(() => socket.ev.off('messages.upsert', dlHandler), 5 * 60 * 1000);
}

// ── Plugin Export ──
module.exports = {
    command: ['bilibili', 'bili', 'bstation'],
    description: 'Search and download Anime & Videos from Bilibili.tv (Bstation)',

    handler: async ({ socket, msg, sender, from, args, prefix, command }) => {
        const chat = sender || from || msg.key.remoteJid;
        const query = (args || []).join(' ').trim();

        if (!query) {
            return await socket.sendMessage(
                chat,
                {
                    text:
                        `━━━[ 📺 𝘽𝙄𝙇𝙄𝘽𝙄𝙇𝙄 𝘿𝙊𝙒𝙉𝙇𝙊𝘼𝘿𝙀𝙍 📺 ]━━━╮\n\n` +
                        `*Usage:*\n` +
                        `${prefix}${command} <anime or video name>\n\n` +
                        `*Example:*\n` +
                        `${prefix}${command} Solo leveling\n` +
                        `${prefix}${command} Bleach\n\n` +
                        `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`
                },
                { quoted: msg }
            );
        }

        try {
            await socket.sendMessage(chat, { react: { text: '🔍', key: msg.key } });

            const allItems = await searchBstation(query);
            if (!allItems.length) {
                await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(
                    chat,
                    { text: `❌ *No results found on Bilibili for:* "${query}"` },
                    { quoted: msg }
                );
            }

            const items = allItems.slice(0, MAX_SEARCH_RESULTS);
            const first = items[0];

            const searchBody =
                `━━━[ 📺 𝘽𝙄𝙇𝙄𝘽𝙄𝙇𝙄 𝙎𝙀𝘼𝙍𝘾𝙃 📺 ]━━━╮\n\n` +
                `🔎 *Query:* ${query}\n` +
                `📊 *Found:* ${allItems.length} result(s)\n\n` +
                `👇 *Click the button below to choose an anime or video*\n` +
                `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

            const searchMsgId = await sendInteractiveCard(socket, chat, msg, {
                imageUrl: first.cover || FALLBACK_THUMB,
                bodyText: searchBody,
                footerText: '© POWERED BY VORTEX MD',
                buttons: [
                    {
                        name: 'single_select',
                        buttonParamsJson: JSON.stringify({
                            title: '🎬 Select Result',
                            sections: [
                                {
                                    title: `RESULTS FOR "${query.toUpperCase()}"`,
                                    rows: items.map((it, i) => ({
                                        title: `${i + 1}. ${it.title.slice(0, 48)}`,
                                        description:
                                            it.type === 'ogv'
                                                ? '📺 Anime Series (Episodes)'
                                                : `🎥 Video${it.duration ? ` • ${it.duration}` : ''}${it.author ? ` • ${it.author}` : ''}`,
                                        id: `bili_item_${i}`
                                    }))
                                }
                            ]
                        })
                    }
                ]
            });

            await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });

            // ── Step 1 Listener: User picks a search result ──
            const itemHandler = async (msgData) => {
                const reply = msgData.messages?.[0];
                if (!reply?.message || reply.key?.remoteJid !== chat) return;

                const selected = parseButtonReply(reply, searchMsgId);
                const match = selected.match(/^bili_item_(\d+)$/);
                if (!match) return;

                const idx = parseInt(match[1], 10);
                const chosen = items[idx];
                if (!chosen) return;

                socket.ev.off('messages.upsert', itemHandler);
                await socket.sendMessage(chat, { react: { text: '⏳', key: reply.key } });

                try {
                    // ── Single Video (UGC) -> Go directly to download menu ──
                    if (chosen.type !== 'ogv') {
                        return await openDownloadMenu(socket, chat, reply, {
                            id: chosen.id,
                            isOgv: false,
                            title: chosen.title,
                            cover: chosen.cover
                        });
                    }

                    // ── Anime Series (OGV) -> Fetch episodes & put them INSIDE button only ──
                    const allEps = await getEpisodes(chosen.id);
                    if (!allEps.length) {
                        throw new Error('No episodes found for this anime.');
                    }

                    const eps = allEps.slice(0, MAX_EPISODES_IN_MENU);
                    const epSections = [];
                    const chunkSize = 25;

                    for (let start = 0; start < eps.length; start += chunkSize) {
                        const slice = eps.slice(start, start + chunkSize);
                        epSections.push({
                            title: `EPISODES ${start + 1} - ${start + slice.length}`,
                            rows: slice.map((ep, offset) => {
                                const epIndex = start + offset;
                                return {
                                    title: String(ep.title || `Episode ${epIndex + 1}`).slice(0, 50),
                                    description: ep.limit ? '🔒 VIP / Limited' : '✅ Available',
                                    id: `bili_ep_${epIndex}`
                                };
                            })
                        });
                    }

                    // Message body intentionally does NOT list episodes — only button shows them
                    const animeBody =
                        `━━━[ 📺 𝘽𝙄𝙇𝙄𝘽𝙄𝙇𝙄 𝘼𝙉𝙄𝙈𝙀 📺 ]━━━╮\n\n` +
                        `📌 *Title:* ${chosen.title}\n` +
                        `🎞️ *Total Episodes:* ${allEps.length}\n\n` +
                        `👇 *Click the button below to pick an episode*\n` +
                        `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

                    const epMenuMsgId = await sendInteractiveCard(socket, chat, reply, {
                        imageUrl: chosen.cover || FALLBACK_THUMB,
                        bodyText: animeBody,
                        footerText: '© POWERED BY VORTEX MD',
                        buttons: [
                            {
                                name: 'single_select',
                                buttonParamsJson: JSON.stringify({
                                    title: '📺 Select Episode',
                                    sections: epSections
                                })
                            }
                        ]
                    });

                    await socket.sendMessage(chat, { react: { text: '✅', key: reply.key } });

                    // ── Step 2 Listener: User picks an episode ──
                    const epHandler = async (epData) => {
                        const epReply = epData.messages?.[0];
                        if (!epReply?.message || epReply.key?.remoteJid !== chat) return;

                        const epChoice = parseButtonReply(epReply, epMenuMsgId);
                        const epMatch = epChoice.match(/^bili_ep_(\d+)$/);
                        if (!epMatch) return;

                        const epIdx = parseInt(epMatch[1], 10);
                        const selectedEp = eps[epIdx];
                        if (!selectedEp) return;

                        socket.ev.off('messages.upsert', epHandler);
                        await socket.sendMessage(chat, { react: { text: '⏳', key: epReply.key } });

                        try {
                            await openDownloadMenu(socket, chat, epReply, {
                                id: selectedEp.episode_id,
                                isOgv: true,
                                title: `${chosen.title} - ${selectedEp.title}`,
                                cover: selectedEp.cover || chosen.cover
                            });
                        } catch (epErr) {
                            console.error('[BILIBILI EP ERROR]', epErr.message);
                            await socket.sendMessage(chat, { react: { text: '❌', key: epReply.key } });
                            await socket.sendMessage(
                                chat,
                                { text: `❌ *Failed to load episode:* ${epErr.message}` },
                                { quoted: epReply }
                            );
                        }
                    };

                    socket.ev.on('messages.upsert', epHandler);
                    setTimeout(() => socket.ev.off('messages.upsert', epHandler), 5 * 60 * 1000);
                } catch (err) {
                    console.error('[BILIBILI ITEM ERROR]', err.message);
                    await socket.sendMessage(chat, { react: { text: '❌', key: reply.key } });
                    await socket.sendMessage(
                        chat,
                        { text: `❌ *Error:* ${err.message}` },
                        { quoted: reply }
                    );
                }
            };

            socket.ev.on('messages.upsert', itemHandler);
            setTimeout(() => socket.ev.off('messages.upsert', itemHandler), 5 * 60 * 1000);
        } catch (err) {
            console.error('[BILIBILI PLUGIN ERROR]', err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                chat,
                { text: `❌ *Error:* ${err.message}` },
                { quoted: msg }
            );
        }
    }
};
