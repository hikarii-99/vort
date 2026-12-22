'use strict';

const https = require('node:https');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { URL } = require('node:url');

let baileys;
try {
    baileys = require('baileys');
} catch {
    baileys = require('@dnuzi/baileys');
}
const { generateWAMessageFromContent, proto, prepareWAMessageMedia } = baileys;

const BASE = 'https://jilhub.org';
const UA =
    'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const FALLBACK_THUMB = 'https://files.catbox.moe/jcx2qo.jpg';
const MAX_RESULTS = 15;
const MAX_DOWNLOAD_BYTES = 180 * 1024 * 1024; // 180MB safety cap

// ── Curl Fallbacks (IPv4 + Browser TLS) ──
function fetchWithCurl(url) {
    return new Promise((resolve, reject) => {
        execFile(
            'curl',
            [
                '-sSL', '-4',
                '--max-time', '20',
                '-A', UA,
                '-H', 'Accept: text/html,application/xhtml+xml',
                '-H', 'Accept-Language: en-US,en;q=0.9',
                '-H', `Referer: ${BASE}/`,
                '-w', '\n__HTTP_CODE__:%{http_code}',
                url
            ],
            { maxBuffer: 10 * 1024 * 1024 },
            (err, stdout) => {
                if (err) return reject(new Error(`curl failed: ${err.message}`));
                const idx = stdout.lastIndexOf('\n__HTTP_CODE__:');
                if (idx === -1) return resolve({ status: 200, body: stdout });
                const body = stdout.slice(0, idx);
                const status = parseInt(stdout.slice(idx + 15).trim(), 10) || 200;
                resolve({ status, body });
            }
        );
    });
}

function fetchBufferWithCurl(url) {
    return new Promise((resolve, reject) => {
        execFile(
            'curl',
            [
                '-sSL', '-4',
                '--max-time', '15',
                '-A', UA,
                '-H', `Referer: ${BASE}/`,
                url
            ],
            { encoding: 'buffer', maxBuffer: 5 * 1024 * 1024 },
            (err, stdout) => {
                if (err || !stdout || stdout.length < 500) {
                    return reject(err || new Error('Empty image buffer'));
                }
                resolve(stdout);
            }
        );
    });
}

function downloadWithCurl(url, outputPath) {
    return new Promise((resolve, reject) => {
        execFile(
            'curl',
            [
                '-sSL', '-4',
                '--max-time', '180',
                '--max-filesize', String(MAX_DOWNLOAD_BYTES),
                '-A', UA,
                '-H', `Referer: ${BASE}/`,
                '-o', outputPath,
                url
            ],
            (err) => {
                if (err) return reject(new Error(`curl download failed: ${err.message}`));
                resolve(outputPath);
            }
        );
    });
}

// ── HTTP Helpers (IPv4 forced + Curl fallback) ──
function fetchPage(url, redirects = 0) {
    if (redirects > 5) return Promise.reject(new Error('Too many redirects'));
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const lib = parsed.protocol === 'https:' ? https : http;

        const req = lib.request(
            {
                hostname: parsed.hostname,
                port: parsed.port || undefined,
                path: parsed.pathname + parsed.search,
                method: 'GET',
                family: 4,
                headers: {
                    'User-Agent': UA,
                    Accept: 'text/html,application/xhtml+xml',
                    'Accept-Language': 'en-US,en;q=0.9',
                    Referer: BASE + '/',
                    Connection: 'close'
                },
                timeout: 15000
            },
            (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    const nextUrl = new URL(res.headers.location, url).href;
                    res.resume();
                    return fetchPage(nextUrl, redirects + 1).then(resolve).catch(reject);
                }
                let data = '';
                res.on('data', (c) => (data += c));
                res.on('end', () => resolve({ status: res.statusCode, body: data }));
            }
        );

        req.on('error', () => {
            fetchWithCurl(url).then(resolve).catch(reject);
        });
        req.on('timeout', () => {
            req.destroy();
            fetchWithCurl(url).then(resolve).catch(reject);
        });
        req.end();
    });
}

function downloadFile(url, outputPath, redirects = 0) {
    if (redirects > 5) return Promise.reject(new Error('Too many redirects'));
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const lib = parsed.protocol === 'https:' ? https : http;

        const req = lib.request(
            {
                hostname: parsed.hostname,
                port: parsed.port || undefined,
                path: parsed.pathname + parsed.search,
                method: 'GET',
                family: 4,
                headers: {
                    'User-Agent': UA,
                    Referer: BASE + '/',
                    Accept: '*/*',
                    Connection: 'close'
                },
                timeout: 180000
            },
            (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    const nextUrl = new URL(res.headers.location, url).href;
                    res.resume();
                    return downloadFile(nextUrl, outputPath, redirects + 1).then(resolve).catch(reject);
                }

                if (res.statusCode !== 200) {
                    res.resume();
                    return downloadWithCurl(url, outputPath).then(resolve).catch(reject);
                }

                const contentLength = parseInt(res.headers['content-length'] || '0', 10);
                if (contentLength > MAX_DOWNLOAD_BYTES) {
                    res.destroy();
                    return reject(new Error('Video file is too large (over 180MB).'));
                }

                let downloaded = 0;
                const writer = fs.createWriteStream(outputPath);

                res.on('data', (chunk) => {
                    downloaded += chunk.length;
                    if (downloaded > MAX_DOWNLOAD_BYTES) {
                        res.destroy();
                        writer.destroy();
                        reject(new Error('Video file exceeded 180MB limit.'));
                    }
                });

                res.pipe(writer);
                writer.on('finish', () => resolve(outputPath));
                writer.on('error', reject);
                res.on('error', () => {
                    writer.destroy();
                    downloadWithCurl(url, outputPath).then(resolve).catch(reject);
                });
            }
        );

        req.on('error', () => {
            downloadWithCurl(url, outputPath).then(resolve).catch(reject);
        });
        req.on('timeout', () => {
            req.destroy();
            downloadWithCurl(url, outputPath).then(resolve).catch(reject);
        });
        req.end();
    });
}

// ── 1. Search Scraper ──
function decodeEntities(str) {
    return String(str || '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/<[^>]+>/g, '')
        .trim();
}

function extractVideos(html) {
    const videos = [];
    const itemRegex =
        /<div class="item\s*"[^>]*>\s*<a href="([^"]+)"[^>]*title="([^"]*)"[^>]*>([\s\S]*?)<\/a>\s*<\/div>/gi;

    let match;
    while ((match = itemRegex.exec(html)) !== null) {
        const link = match[1].startsWith('http') ? match[1] : BASE + match[1];
        const title = decodeEntities(match[2]) || 'Untitled Video';
        const block = match[3];

        const thumb =
            block.match(/data-original="([^"]+)"/i) ||
            block.match(/src="(https?:\/\/[^"]+\/videos_screenshots\/[^"]+)"/i);
        const dur = block.match(/<div class="duration">([\d:]+)<\/div>/i);
        const rat = block.match(/<div class="rating[^"]*">\s*(\d+%)\s*<\/div>/i);
        const viewsM = block.match(/<div class="views">([^<]+)<\/div>/i);
        const q = block.match(/<span class="is-hd[^"]*">([^<]+)<\/span>/i);

        videos.push({
            title,
            link,
            thumbnail: thumb ? thumb[1] : null,
            duration: dur ? dur[1].trim() : 'N/A',
            views: viewsM ? viewsM[1].trim() : 'N/A',
            rating: rat ? rat[1] : 'N/A',
            quality: q ? q[1].trim() : 'SD'
        });
    }

    return videos;
}

async function searchJilHub(query) {
    const encoded = encodeURIComponent(query).replace(/%20/g, '+');
    const url = `${BASE}/search/${encoded}/`;
    const res = await fetchPage(url);
    if (res.status !== 200) throw new Error(`Search failed (HTTP ${res.status})`);
    return extractVideos(res.body);
}

// ── 2. Direct Link Extractor ──
async function getVideoDetails(pageUrl) {
    const page = await fetchPage(pageUrl);
    if (page.status !== 200) throw new Error(`Page load failed (HTTP ${page.status})`);

    const html = page.body;
    let direct = null;
    let download = null;
    let title = null;
    let poster = null;

    const ldMatch = html.match(/"contentUrl"\s*:\s*"([^"]+\.mp4\/?)"/i);
    if (ldMatch) direct = ldMatch[1];

    if (!direct) {
        const vu = html.match(/video_url\s*:\s*['"](?:function\/\d+\/)?(https?:\/\/[^'"]+\.mp4\/?)['"]/i);
        if (vu) direct = vu[1];
    }

    const dlMatch = html.match(
        /href="(https?:\/\/jilhub\.org\/get_file\/[^"]+\.mp4\/?\?[^"]*download=true)"/i
    );
    if (dlMatch) download = dlMatch[1];

    if (!direct) {
        const any = html.match(/https?:\/\/jilhub\.org\/get_file\/[^"'\s]+\.mp4\/?/i);
        if (any) direct = any[0];
    }

    const titleM = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || html.match(/"name"\s*:\s*"([^"]+)"/);
    if (titleM) title = decodeEntities(titleM[1]);

    const postM =
        html.match(/"thumbnailUrl"\s*:\s*"([^"]+)"/i) ||
        html.match(/preview_url\s*:\s*['"]([^'"]+)['"]/i);
    if (postM) poster = postM[1];

    const mp4Url = direct || download;
    if (!mp4Url) throw new Error('No direct MP4 link found on this page.');

    return { title, direct, download, mp4Url, poster };
}

// ── Helper: Send Interactive Message with Image Header ──
async function sendInteractiveCard(socket, chat, quotedMsg, { imageUrl, bodyText, footerText, buttons }) {
    let imageMessage = null;
    try {
        const imgBuf = await fetchBufferWithCurl(imageUrl || FALLBACK_THUMB);
        const media = await prepareWAMessageMedia(
            { image: imgBuf },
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

// ── Helper: Parse single_select, quick_reply, legacy buttons & text replies ──
function parseButtonReply(reply, targetMsgId) {
    const message =
        reply.message?.ephemeralMessage?.message ||
        reply.message?.deviceSentMessage?.message ||
        reply.message;
    if (!message) return '';

    // 1. single_select / native_flow reply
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

    // 2. quick_reply button (templateButtonReplyMessage)
    if (message.templateButtonReplyMessage) {
        const stanzaId = message.templateButtonReplyMessage.contextInfo?.stanzaId;
        if (!stanzaId || stanzaId === targetMsgId) {
            return String(message.templateButtonReplyMessage.selectedId || '').trim();
        }
    }

    // 3. legacy buttonsResponseMessage
    if (message.buttonsResponseMessage) {
        const stanzaId = message.buttonsResponseMessage.contextInfo?.stanzaId;
        if (!stanzaId || stanzaId === targetMsgId) {
            return String(message.buttonsResponseMessage.selectedButtonId || '').trim();
        }
    }

    // 4. normal text reply (1 / 2)
    if (message.extendedTextMessage?.contextInfo?.stanzaId === targetMsgId) {
        return String(message.conversation || message.extendedTextMessage?.text || '').trim();
    }

    return '';
}

// ── Plugin Export ──
module.exports = {
    command: ['jh', 'jilhub'],
    description: 'Search and download videos from JilHub with interactive buttons',

    handler: async ({ socket, msg, sender, from, args, prefix, command }) => {
        const chat = sender || from || msg.key.remoteJid;
        const query = (args || []).join(' ').trim();

        if (!query) {
            return await socket.sendMessage(
                chat,
                {
                    text:
                        `━━━[ 🎬 𝙅𝙄𝙇𝙃𝙐𝘽 𝘿𝙊𝙒𝙉𝙇𝙊𝘼𝘿𝙀𝙍 🎬 ]━━━╮\n\n` +
                        `*Usage:*\n` +
                        `${prefix}${command} <search query>\n\n` +
                        `*Example:*\n` +
                        `${prefix}${command} new\n` +
                        `${prefix}${command} sri lanka\n\n` +
                        `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`
                },
                { quoted: msg }
            );
        }

        try {
            await socket.sendMessage(chat, { react: { text: '🔍', key: msg.key } });

            const allVideos = await searchJilHub(query);
            if (!allVideos.length) {
                await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(
                    chat,
                    { text: `❌ *No results found for:* "${query}"` },
                    { quoted: msg }
                );
            }

            const videos = allVideos.slice(0, MAX_RESULTS);
            const first = videos[0];

            const previewLines = videos
                .slice(0, 8)
                .map((v, i) => `*${i + 1}.* ${v.title.slice(0, 55)} _(${v.duration})_`)
                .join('\n');

            const searchBody =
                `━━━[ 🎬 𝙅𝙄𝙇𝙃𝙐𝘽 𝙎𝙀𝘼𝙍𝘾𝙃 🎬 ]━━━╮\n\n` +
                `🔎 *Query:* ${query}\n` +
                `📊 *Found:* ${allVideos.length} videos (showing ${videos.length})\n\n` +
                `${previewLines}\n\n` +
                `👇 *Select a video from the button below*\n` +
                `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

            const searchMsgId = await sendInteractiveCard(socket, chat, msg, {
                imageUrl: first.thumbnail || FALLBACK_THUMB,
                bodyText: searchBody,
                footerText: '© POWERED BY VORTEX MD',
                buttons: [
                    {
                        name: 'single_select',
                        buttonParamsJson: JSON.stringify({
                            title: '🎬 Select Video',
                            sections: [
                                {
                                    title: `RESULTS FOR "${query.toUpperCase()}"`,
                                    rows: videos.map((v, i) => ({
                                        title: `${i + 1}. ${v.title.slice(0, 45)}`,
                                        description: `⏱️ ${v.duration} | 👁️ ${v.views} | 👍 ${v.rating} | ${v.quality}`,
                                        id: `jh_pick_${i}`
                                    }))
                                }
                            ]
                        })
                    }
                ]
            });

            await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });

            // ── Step 2 Listener: User selects a video from search results ──
            const pickHandler = async (msgData) => {
                const reply = msgData.messages?.[0];
                if (!reply?.message || reply.key?.remoteJid !== chat) return;

                const selected = parseButtonReply(reply, searchMsgId);
                if (!selected) return;

                let idx = -1;
                const btnMatch = selected.match(/^jh_pick_(\d+)$/);
                if (btnMatch) {
                    idx = parseInt(btnMatch[1], 10);
                } else if (/^\d+$/.test(selected)) {
                    idx = parseInt(selected, 10) - 1;
                }

                if (idx < 0 || idx >= videos.length) return;

                socket.ev.off('messages.upsert', pickHandler);
                const chosen = videos[idx];

                await socket.sendMessage(chat, { react: { text: '⏳', key: reply.key } });

                try {
                    const details = await getVideoDetails(chosen.link);
                    const finalTitle = details.title || chosen.title;
                    const finalThumb = details.poster || chosen.thumbnail || FALLBACK_THUMB;

                    const detailsBody =
                        `━━━[ 🎬 𝙑𝙄𝘿𝙀𝙊 𝘿𝙀𝙏𝘼𝙄𝙇𝙎 🎬 ]━━━╮\n\n` +
                        `📌 *Title:* ${finalTitle}\n` +
                        `⏱️ *Duration:* ${chosen.duration}\n` +
                        `👁️ *Views:* ${chosen.views}\n` +
                        `👍 *Rating:* ${chosen.rating}\n` +
                        `🎞️ *Quality:* ${chosen.quality}\n` +
                        `🔗 *Link:* ${chosen.link}\n\n` +
                        `👇 *Choose download format:*\n` +
                        `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

                    const dlMenuMsgId = await sendInteractiveCard(socket, chat, reply, {
                        imageUrl: finalThumb,
                        bodyText: detailsBody,
                        footerText: '© POWERED BY VORTEX MD',
                        buttons: [
                            {
                                name: 'quick_reply',
                                buttonParamsJson: JSON.stringify({
                                    display_text: '🎥 Download as Video',
                                    id: 'jh_dl_video'
                                })
                            },
                            {
                                name: 'quick_reply',
                                buttonParamsJson: JSON.stringify({
                                    display_text: '📁 Download as Document',
                                    id: 'jh_dl_doc'
                                })
                            }
                        ]
                    });

                    await socket.sendMessage(chat, { react: { text: '✅', key: reply.key } });

                    // ── Step 3 Listener: User selects Video or Document ──
                    const dlHandler = async (dlData) => {
                        const dlReply = dlData.messages?.[0];
                        if (!dlReply?.message || dlReply.key?.remoteJid !== chat) return;

                        const choice = parseButtonReply(dlReply, dlMenuMsgId);
                        if (!choice) return;

                        let isVideo = null;
                        if (choice === 'jh_dl_video' || choice === '1') isVideo = true;
                        else if (choice === 'jh_dl_doc' || choice === '2') isVideo = false;
                        else return;

                        socket.ev.off('messages.upsert', dlHandler);

                        await socket.sendMessage(chat, { react: { text: '⬇️', key: dlReply.key } });
                        await socket.sendMessage(
                            chat,
                            { text: `⬇️ *Downloading as ${isVideo ? 'Video' : 'Document'}...*` },
                            { quoted: dlReply }
                        );

                        const tempPath = path.join(
                            os.tmpdir(),
                            `vortex_jh_${crypto.randomBytes(6).toString('hex')}.mp4`
                        );

                        try {
                            await downloadFile(details.mp4Url, tempPath);

                            if (!fs.existsSync(tempPath) || fs.statSync(tempPath).size < 10000) {
                                throw new Error('Downloaded file is empty or corrupted.');
                            }

                            const safeName =
                                finalTitle
                                    .replace(/[^a-zA-Z0-9\s_-]/g, '')
                                    .trim()
                                    .replace(/\s+/g, '_')
                                    .slice(0, 60) || 'jilhub_video';
                            const fileName = `${safeName}.mp4`;

                            const caption =
                                `🎬 *VORTEX MD | JilHub Downloader*\n\n` +
                                `📌 *${finalTitle}*\n` +
                                `⏱️ *Duration:* ${chosen.duration}\n` +
                                `🎞️ *Quality:* ${chosen.quality}\n` +
                                `📁 *Format:* ${isVideo ? 'Video' : 'Document'}\n\n` +
                                `> *Powered by VORTEX MD*`;

                            if (isVideo) {
                                await socket.sendMessage(
                                    chat,
                                    {
                                        video: { url: tempPath },
                                        mimetype: 'video/mp4',
                                        caption
                                    },
                                    { quoted: dlReply }
                                );
                            } else {
                                await socket.sendMessage(
                                    chat,
                                    {
                                        document: { url: tempPath },
                                        mimetype: 'video/mp4',
                                        fileName,
                                        caption
                                    },
                                    { quoted: dlReply }
                                );
                            }

                            await socket.sendMessage(chat, { react: { text: '✅', key: dlReply.key } });
                        } catch (dlErr) {
                            console.error('[JH DOWNLOAD ERROR]', dlErr.message);
                            await socket.sendMessage(chat, { react: { text: '❌', key: dlReply.key } });
                            await socket.sendMessage(
                                chat,
                                { text: `❌ *Download Failed:* ${dlErr.message}` },
                                { quoted: dlReply }
                            );
                        } finally {
                            if (fs.existsSync(tempPath)) {
                                try {
                                    fs.unlinkSync(tempPath);
                                } catch {}
                            }
                        }
                    };

                    socket.ev.on('messages.upsert', dlHandler);
                    setTimeout(() => socket.ev.off('messages.upsert', dlHandler), 5 * 60 * 1000);
                } catch (detErr) {
                    console.error('[JH DETAILS ERROR]', detErr.message);
                    await socket.sendMessage(chat, { react: { text: '❌', key: reply.key } });
                    await socket.sendMessage(
                        chat,
                        { text: `❌ *Failed to get video link:* ${detErr.message}` },
                        { quoted: reply }
                    );
                }
            };

            socket.ev.on('messages.upsert', pickHandler);
            setTimeout(() => socket.ev.off('messages.upsert', pickHandler), 5 * 60 * 1000);
        } catch (err) {
            console.error('[JH PLUGIN ERROR]', err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                chat,
                { text: `❌ *Error:* ${err.message}` },
                { quoted: msg }
            );
        }
    }
};
