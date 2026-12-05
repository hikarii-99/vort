const axios = require('axios');
const yts = require('yt-search');
const { generateWAMessageFromContent, proto, prepareWAMessageMedia } = require('baileys');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const QUALITIES = ['144', '240', '360', '480', '720', '1080'];

async function searchYT(query) {
    const r = await yts(query);
    const videos = r.videos;
    if (!videos.length) throw new Error('No results found');
    return videos[0];
}

async function downloadFromOracleBackend(videoUrl, quality, outputPath) {
    const baseUrl = (process.env.YT_BACKEND_URL || '').replace(/\/+$/, '');
    const apiKey = (process.env.YT_BACKEND_KEY || 'vortex_secret_123').trim();

    if (!baseUrl) {
        throw new Error('YT_BACKEND_URL is not configured in Railway Variables.');
    }

    const endpoint = `${baseUrl}/download?url=${encodeURIComponent(videoUrl)}&quality=${encodeURIComponent(quality)}&key=${encodeURIComponent(apiKey)}`;

    const response = await axios({
        method: 'GET',
        url: endpoint,
        responseType: 'stream',
        timeout: 240000,
        validateStatus: () => true
    });

    if (response.status !== 200) {
        let errText = `Backend HTTP ${response.status}`;
        try {
            const chunks = [];
            for await (const chunk of response.data) chunks.push(chunk);
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (parsed?.error) errText = parsed.error;
        } catch {}
        throw new Error(errText);
    }

    await new Promise((resolve, reject) => {
        const writer = fs.createWriteStream(outputPath);
        response.data.pipe(writer);
        writer.on('error', reject);
        writer.on('finish', resolve);
    });

    return outputPath;
}

module.exports = {
    command: ['yt', 'ytdl', 'youtube', 'video'],
    description: 'Download YouTube Videos via Oracle yt-dlp Backend',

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

            const isUrl = /(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|shorts\/))([\w-]+)/.test(input);
            let videoUrl, ytdata;

            if (isUrl) {
                videoUrl = input.split('&')[0];
                try {
                    const videoId = videoUrl.match(/(?:youtu\.be\/|v=|shorts\/)([\w-]+)/)?.[1];
                    ytdata = videoId ? await yts({ videoId }) : { title: 'YouTube Video', url: videoUrl };
                } catch {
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

                    const tempFilePath = path.join(os.tmpdir(), `vortex_yt_${crypto.randomBytes(6).toString('hex')}.mp4`);

                    try {
                        await downloadFromOracleBackend(videoUrl, quality, tempFilePath);

                        if (!fs.existsSync(tempFilePath) || fs.statSync(tempFilePath).size < 10000) {
                            throw new Error('Downloaded file is empty or corrupted.');
                        }

                        const title = ytdata.title || 'YouTube Video';
                        const caption = `🎬 *VORTEX MD | YouTube Downloader*\n\n` +
                            `📌 *${title}*\n` +
                            `🎬 Quality: ${quality}p\n` +
                            `📁 Format: ${isVideo ? 'Video' : 'Document'}\n\n` +
                            `> *Powered by VORTEX MD*`;

                        const safeTitle = title.replace(/[^a-zA-Z0-9\s_-]/g, '').trim().replace(/\s+/g, '_') || 'video';
                        const fileName = `${safeTitle}_${quality}p.mp4`;

                        if (isVideo) {
                            await socket.sendMessage(senderID, {
                                video: { url: tempFilePath },
                                mimetype: 'video/mp4',
                                caption
                            }, { quoted: reply });
                        } else {
                            await socket.sendMessage(senderID, {
                                document: { url: tempFilePath },
                                mimetype: 'video/mp4',
                                fileName,
                                caption
                            }, { quoted: reply });
                        }

                        await socket.sendMessage(senderID, { react: { text: '✅', key: reply.key } });
                    } catch (e) {
                        console.error('YT Oracle Backend error:', e.message);
                        await socket.sendMessage(senderID, {
                            text: `❌ *Download failed:* ${e.message}`
                        }, { quoted: reply });
                        await socket.sendMessage(senderID, { react: { text: '❌', key: reply.key } });
                    } finally {
                        if (fs.existsSync(tempFilePath)) {
                            try { fs.unlinkSync(tempFilePath); } catch {}
                        }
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
