'use strict';

const https = require('node:https');
const { createDecipheriv } = require('node:crypto');
const yts = require('yt-search');

let baileys;
try {
    baileys = require('baileys');
} catch {
    baileys = require('@dnuzi/baileys');
}
const { generateWAMessageFromContent, proto, prepareWAMessageMedia } = baileys;

const QUALITIES = ['144', '240', '360', '480', '720', '1080'];

// ── Save-Tube Scraper ──
const CDN_HOST = /^cdn[0-9]+\.savetube\.vip$/;
const ORIGIN = 'https://save-tube.com';
const AES_KEY = Buffer.from('c5d58ef67a7584e4a29f6c35bbc4eb12', 'hex');

function extractVideoID(input) {
    const invalid = new Error('Invalid YouTube URL or 11-character video ID');
    if (typeof input !== 'string') throw invalid;

    const value = input.trim();
    if (/^[\w-]{11}$/.test(value)) return value;

    let u;
    try {
        u = new URL(value);
    } catch {
        throw invalid;
    }

    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.port) {
        throw invalid;
    }

    const host = u.hostname.replace(/^(www|m|music)\./, '');
    let id;
    if (host === 'youtu.be') {
        id = u.pathname.match(/^\/([\w-]{11})\/?$/)?.[1];
    } else if (host === 'youtube.com') {
        id = /^\/watch\/?$/.test(u.pathname)
            ? u.searchParams.get('v')
            : u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})\/?$/)?.[1];
    }

    if (!/^[\w-]{11}$/.test(id || '')) throw invalid;
    return id;
}

function send(hostname, reqPath, payload) {
    const body = payload ? JSON.stringify(payload) : null;
    const headers = {
        Accept: 'application/json, text/plain, */*',
        Origin: ORIGIN,
        Referer: ORIGIN + '/youtube-to-mp3/',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Site': 'cross-site',
        'User-Agent': 'SaveTubeNode/1.0 (Node.js)',
    };

    if (body) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(body);
    }

    return new Promise((resolve, reject) => {
        const req = https.request(
            { hostname, path: reqPath, method: body ? 'POST' : 'GET', headers },
            (res) => {
                res.on('error', reject);
                if (res.statusCode !== 200) {
                    const extra = res.statusCode === 429 ? ' Rate limit reached, try again later.' : '';
                    reject(new Error(`Save-Tube ${reqPath} HTTP ${res.statusCode}.${extra}`));
                    res.destroy();
                    return;
                }

                let size = 0;
                const chunks = [];
                res.on('data', (chunk) => {
                    size += chunk.length;
                    if (size > 2 * 1024 * 1024) {
                        return res.destroy(new Error('Save-Tube response too large'));
                    }
                    chunks.push(chunk);
                });

                res.on('end', () => {
                    try {
                        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                    } catch {
                        reject(new Error(`Save-Tube returned invalid JSON on ${reqPath}`));
                    }
                });
            }
        );

        const timer = setTimeout(
            () => req.destroy(Object.assign(new Error(`Save-Tube timeout on ${reqPath}`), { code: 'ETIMEDOUT' })),
            35000
        );
        req.once('close', () => clearTimeout(timer));
        req.once('error', reject);
        req.end(body);
    });
}

async function request(hostname, reqPath, payload) {
    try {
        return await send(hostname, reqPath, payload);
    } catch (error) {
        if (reqPath === '/download' || !['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.code)) {
            throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 1200));
        return send(hostname, reqPath, payload);
    }
}

async function getCdn() {
    const { cdn } = await request('media.savetube.vip', '/api/random-cdn');
    if (typeof cdn !== 'string' || !CDN_HOST.test(cdn)) {
        throw new Error('Invalid Save-Tube CDN host');
    }
    return cdn;
}

function unpack(data) {
    if (data && typeof data === 'object') return data;
    try {
        const bytes = Buffer.from(data, 'base64');
        const decoder = createDecipheriv('aes-128-cbc', AES_KEY, bytes.subarray(0, 16));
        const decrypted = Buffer.concat([decoder.update(bytes.subarray(16)), decoder.final()]);
        return JSON.parse(decrypted.toString('utf8'));
    } catch {
        throw new Error('Failed to decrypt Save-Tube metadata');
    }
}

async function callSaveTube(query, downloadType, requestedQuality) {
    const id = extractVideoID(query);
    const host = await getCdn();

    const info = await request(host, '/v2/info', {
        url: `https://www.youtube.com/watch?v=${id}`,
    });

    if (!info?.status || !info.data) {
        throw new Error('Save-Tube could not read this video');
    }

    const meta = unpack(info.data);
    const formats = downloadType === 'audio' ? meta?.audio_formats : meta?.video_formats;

    if (!Array.isArray(formats) || formats.length === 0) {
        throw new Error(`No ${downloadType} formats available for this video`);
    }

    const targetQuality = String(requestedQuality).replace(/p$/i, '').trim();
    const selected = formats.find((f) => String(f.quality) === targetQuality) || formats[0];
    const expectedExt = downloadType === 'audio' ? '.mp3' : '.mp4';

    let link = null;
    if (selected.url) {
        try {
            const u = new URL(selected.url);
            if (
                u.protocol === 'https:' &&
                CDN_HOST.test(u.hostname) &&
                !u.username &&
                !u.password &&
                !u.port &&
                u.pathname.toLowerCase().endsWith(expectedExt)
            ) {
                link = u.href;
            }
        } catch {
            // ignore invalid direct url
        }
    }

    if (!link && meta.key) {
        const result = await request(await getCdn(), '/download', {
            downloadType,
            quality: String(selected.quality),
            key: meta.key,
        });
        link = result?.data?.downloadUrl;
    }

    if (!link) {
        throw new Error(`Save-Tube did not return a ${downloadType} download link`);
    }

    const parsedUrl = new URL(link);
    if (
        parsedUrl.protocol !== 'https:' ||
        !CDN_HOST.test(parsedUrl.hostname) ||
        parsedUrl.username ||
        parsedUrl.password ||
        parsedUrl.port ||
        !parsedUrl.pathname.toLowerCase().endsWith(expectedExt)
    ) {
        throw new Error(`Unexpected Save-Tube ${expectedExt} link`);
    }

    return {
        id,
        title: meta.title || id,
        thumbnail: meta.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
        duration: meta.durationLabel || meta.duration || null,
        quality: String(selected.quality),
        type: downloadType,
        url: parsedUrl.href,
        createdAt: new Date().toISOString(),
    };
}

function ytmp4(query, quality) {
    if (!query) return Promise.reject(new Error('Missing url'));
    return callSaveTube(query, 'video', quality || '720');
}

async function searchYT(query) {
    const r = await yts(query);
    const videos = r.videos;
    if (!videos.length) throw new Error('No results found');
    return videos[0];
}

// ── Plugin Export ──
module.exports = {
    command: ['yt', 'ytdl', 'youtube', 'video'],
    description: 'Download YouTube Videos via Save-Tube',

    handler: async ({ socket, msg, sender, args, prefix }) => {
        try {
            const input = args.join(' ').trim();

            if (!input) {
                return await socket.sendMessage(sender, {
                    text: `━━━[ 🎬 𝙑𝙄𝘿𝙀𝙊 𝘿𝙊𝙒𝙉𝙇𝙊𝘼𝘿𝙀𝙍 🎬 ]━━━╮\n\n` +
                        `*Usage:*\n` +
                        `${prefix}yt <video name>\n` +
                        `${prefix}yt <youtube url>\n\n` +
                        `*Example:*\n` +
                        `${prefix}yt Alan Walker Faded\n` +
                        `${prefix}yt https://youtu.be/xxxxx\n\n` +
                        `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`
                }, { quoted: msg });
            }

            await socket.sendMessage(sender, { react: { text: '🔍', key: msg.key } });

            const isUrl = /(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|shorts\/|live\/|embed\/))([\w-]+)/.test(input);
            let videoUrl, ytdata;

            if (isUrl) {
                try {
                    const videoId = extractVideoID(input);
                    videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
                    ytdata = await yts({ videoId });
                } catch {
                    videoUrl = input.split('&')[0];
                    ytdata = { title: 'YouTube Video', url: videoUrl };
                }
            } else {
                ytdata = await searchYT(input);
                videoUrl = ytdata.url;
            }

            const menuCaption = `━━━[ 🎬 𝙑𝙄𝘿𝙀𝙊 𝘿𝙊𝙒𝙉𝙇𝙊𝘼𝘿𝙀𝙍 🎬 ]━━━╮\n\n` +
                `📌 *Title:* ${ytdata.title || 'YouTube Video'}\n` +
                `🎬 *Channel:* ${ytdata.author?.name || 'YouTube'}\n` +
                `👁️ *Views:* ${ytdata.views || 'N/A'}\n` +
                `⏱️ *Duration:* ${ytdata.timestamp || 'N/A'}\n` +
                `🕒 *Uploaded:* ${ytdata.ago || 'N/A'}\n` +
                `🔗 *Link:* ${videoUrl}\n\n` +
                `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

            const thumb = ytdata.thumbnail || ytdata.image || 'https://files.catbox.moe/jcx2qo.jpg';

            const media = await prepareWAMessageMedia(
                { image: { url: thumb } },
                { upload: socket.waUploadToServer }
            );

            const interactiveMsg = proto.Message.InteractiveMessage.create({
                body: proto.Message.InteractiveMessage.Body.create({ text: menuCaption }),
                footer: proto.Message.InteractiveMessage.Footer.create({ text: "© POWERED BY VORTEX BOT TEAM" }),
                header: proto.Message.InteractiveMessage.Header.create({
                    hasMediaAttachment: true,
                    imageMessage: media.imageMessage
                }),
                nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
                    buttons: [
                        {
                            name: "single_select",
                            buttonParamsJson: JSON.stringify({
                                title: "🎥 Download Video",
                                sections: [
                                    {
                                        title: "SELECT VIDEO QUALITY",
                                        rows: [
                                            { title: "144p Video", description: "Low quality", id: "1.1" },
                                            { title: "240p Video", description: "Standard low", id: "1.2" },
                                            { title: "360p Video", description: "Mobile quality", id: "1.3" },
                                            { title: "480p Video", description: "Medium quality", id: "1.4" },
                                            { title: "720p Video", description: "HD quality", id: "1.5" },
                                            { title: "1080p Video", description: "Full HD", id: "1.6" }
                                        ]
                                    }
                                ]
                            })
                        },
                        {
                            name: "single_select",
                            buttonParamsJson: JSON.stringify({
                                title: "📁 Download Document",
                                sections: [
                                    {
                                        title: "SELECT DOCUMENT QUALITY",
                                        rows: [
                                            { title: "144p Document", description: "Low quality file", id: "2.1" },
                                            { title: "240p Document", description: "Standard low file", id: "2.2" },
                                            { title: "360p Document", description: "Standard file", id: "2.3" },
                                            { title: "480p Document", description: "Medium file", id: "2.4" },
                                            { title: "720p Document", description: "HD file", id: "2.5" },
                                            { title: "1080p Document", description: "Full HD file", id: "2.6" }
                                        ]
                                    }
                                ]
                            })
                        }
                    ]
                }),
                contextInfo: { mentionedJid: [sender] }
            });

            const fullMsg = generateWAMessageFromContent(
                sender,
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
                    quoted: msg
                }
            );

            await socket.relayMessage(sender, fullMsg.message, {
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

            const menuMsgId = fullMsg.key.id;
            await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });

            const replyHandler = async (msgData) => {
                const reply = msgData.messages?.[0];
                if (!reply?.message || !reply.key?.remoteJid) return;

                const senderID = reply.key.remoteJid;
                if (senderID !== sender) return;

                const message = reply.message.ephemeralMessage?.message || reply.message;
                let selectedOption = '';

                if (message.interactiveResponseMessage?.nativeFlowResponseMessage) {
                    const stanzaId = message.interactiveResponseMessage.contextInfo?.stanzaId;
                    if (!stanzaId || stanzaId === menuMsgId) {
                        try {
                            const params = JSON.parse(message.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
                            selectedOption = params.id || params.rowId || '';
                        } catch {}
                    }
                } else if (message.extendedTextMessage?.contextInfo?.stanzaId === menuMsgId) {
                    selectedOption = (message.conversation || message.extendedTextMessage?.text || '').trim();
                }

                const match = selectedOption.match(/^([12])\.([1-6])$/);

                if (match) {
                    socket.ev.off('messages.upsert', replyHandler);

                    const formatType = match[1];
                    const quality = QUALITIES[parseInt(match[2], 10) - 1];
                    const isVideo = formatType === '1';

                    await socket.sendMessage(senderID, { react: { text: '⏳', key: reply.key } });

                    try {
                        const result = await ytmp4(videoUrl, quality);
                        const dlUrl = result.url;
                        const actualQuality = result.quality || quality;
                        const title = result.title || ytdata.title || 'YouTube Video';

                        const caption = `🎬 *VORTEX MD | YouTube Downloader*\n\n` +
                            `📌 *${title}*\n` +
                            `🎬 Quality: ${actualQuality}p\n` +
                            `📁 Format: ${isVideo ? 'Video' : 'Document'}\n\n` +
                            `> *Powered by VORTEX MD*`;

                        const safeTitle = title.replace(/[^a-zA-Z0-9\s_-]/g, '').trim().replace(/\s+/g, '_') || `video_${result.id}`;
                        const fileName = `${safeTitle}_${actualQuality}p.mp4`;

                        if (isVideo) {
                            await socket.sendMessage(senderID, {
                                video: { url: dlUrl },
                                mimetype: 'video/mp4',
                                caption
                            }, { quoted: reply });
                        } else {
                            await socket.sendMessage(senderID, {
                                document: { url: dlUrl },
                                mimetype: 'video/mp4',
                                fileName,
                                caption
                            }, { quoted: reply });
                        }

                        await socket.sendMessage(senderID, { react: { text: '✅', key: reply.key } });
                    } catch (e) {
                        console.error('YT Save-Tube error:', e.message);
                        await socket.sendMessage(senderID, {
                            text: `❌ *Download failed:* ${e.message}`
                        }, { quoted: reply });
                        await socket.sendMessage(senderID, { react: { text: '❌', key: reply.key } });
                    }
                }
            };

            socket.ev.on('messages.upsert', replyHandler);
            setTimeout(() => socket.ev.off('messages.upsert', replyHandler), 5 * 60 * 1000);

        } catch (err) {
            console.error('YT plugin error:', err.message);
            await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(sender, { text: `❌ *Error:* ${err.message}` }, { quoted: msg });
        }
    }
};
