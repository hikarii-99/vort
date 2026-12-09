const axios = require('axios');
const crypto = require('crypto');

let baileys;
try {
    baileys = require('baileys');
} catch {
    baileys = require('@dnuzi/baileys');
}
const { proto, prepareWAMessageMedia, generateWAMessageFromContent } = baileys;

// ── Lightweight Memory Cache (Auto-cleanup, Max 50 entries, 30 min TTL) ──
const CACHE_TTL = 30 * 60 * 1000;
const MAX_CACHE_ITEMS = 50;

const searchCache = new Map();       // key -> { query, results, time }
const queryKeyCache = new Map();     // lowercase query -> searchKey
const seriesCache = new Map();       // key -> { title, date, thumbnail, links, url, time }
const urlKeyCache = new Map();       // seriesUrl -> seriesKey
const activeDownloads = new Map();   // chatJid -> { cancelled: boolean }

function genKey(prefix) {
    return `${prefix}_${crypto.randomBytes(3).toString('hex')}`;
}

function setWithLimit(map, key, value) {
    if (map.size >= MAX_CACHE_ITEMS) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
    }
    map.set(key, value);
}

function getValidCache(map, key) {
    const entry = map.get(key);
    if (!entry) return null;
    if (Date.now() - entry.time > CACHE_TTL) {
        map.delete(key);
        return null;
    }
    return entry;
}

function cleanEpName(link, index) {
    try {
        const raw = decodeURIComponent(link.split('/').pop() || '').replace(/\.html$/i, '');
        const clean = raw
            .replace(/\.(THENKIRI|NKIRI)\.COM\./gi, '.')
            .replace(/\(.*?\)/g, '')
            .replace(/[._]+/g, ' ')
            .trim();
        return (clean || `Episode ${index + 1}`).slice(0, 60);
    } catch {
        return `Episode ${index + 1}`;
    }
}

function getMimeType(filename = '') {
    const lower = filename.toLowerCase();
    if (lower.endsWith('.mp4')) return 'video/mp4';
    if (lower.endsWith('.mkv')) return 'video/x-matroska';
    if (lower.endsWith('.avi')) return 'video/x-msvideo';
    return 'video/x-matroska';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Helper: Send Interactive Button Card (Image Header + NativeFlow) ──
async function sendInteractiveCard(socket, jid, { imageUrl, bodyText, footerText, buttons, quoted }) {
    let headerObj = { hasMediaAttachment: false };

    if (imageUrl) {
        try {
            const media = await prepareWAMessageMedia(
                { image: { url: imageUrl } },
                { upload: socket.waUploadToServer }
            );
            headerObj = {
                hasMediaAttachment: true,
                imageMessage: media.imageMessage
            };
        } catch {
            headerObj = { hasMediaAttachment: false };
        }
    }

    const msgContent = generateWAMessageFromContent(
        jid,
        {
            viewOnceMessage: {
                message: {
                    messageContextInfo: {
                        deviceListMetadata: {},
                        deviceListMetadataVersion: 2
                    },
                    interactiveMessage: proto.Message.InteractiveMessage.create({
                        header: proto.Message.InteractiveMessage.Header.create(headerObj),
                        body: proto.Message.InteractiveMessage.Body.create({ text: bodyText }),
                        footer: proto.Message.InteractiveMessage.Footer.create({ text: footerText || 'VORTEX MD' }),
                        nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
                            buttons
                        })
                    })
                }
            }
        },
        { userJid: socket.user.id, quoted }
    );

    await socket.relayMessage(jid, msgContent.message, { messageId: msgContent.key.id });
    return msgContent;
}

// ── Helper: Download & Send Single Episode ──
async function sendSingleEpisode(socket, jid, seriesTitle, epUrl, epNum, quotedMsg) {
    const dlApi = `https://apis.davidcyriltech.my.id/nkiri/download?url=${encodeURIComponent(epUrl)}`;
    const dlRes = await axios.get(dlApi, { timeout: 30000 });
    const dl = dlRes.data;

    if (!dl?.success || !dl?.download_url) {
        throw new Error('Failed to get download link.');
    }

    const fileName = dl.filename || `${seriesTitle}_EP${epNum}.mkv`;
    const dlCaption =
        `🎬 *VORTEX MD | TV Series*\n\n` +
        `📺 *${seriesTitle}*\n` +
        `🎞️ *Episode:* ${epNum}\n` +
        `📄 *File:* ${fileName}\n` +
        `💾 *Size:* ${dl.size || 'N/A'}\n\n` +
        `> *Powered by VORTEX MD*`;

    await socket.sendMessage(
        jid,
        {
            document: { url: dl.download_url },
            mimetype: getMimeType(fileName),
            fileName,
            caption: dlCaption
        },
        quotedMsg ? { quoted: quotedMsg } : {}
    );
}

module.exports = {
    command: ['tvseries', 'series', 'tv', 'tv_info', 'tv_dl', 'tv_all', 'tv_stop'],
    description: 'Search and Download TV Series with Interactive Buttons & Memory Cache',
    ownerOnly: false,

    handler: async ({ socket, msg, sender, args, command, prefix }) => {
        try {
            // ── 1. STOP BULK DOWNLOAD ──
            if (command === 'tv_stop') {
                const task = activeDownloads.get(sender);
                if (!task) {
                    return await socket.sendMessage(sender, {
                        text: 'ℹ️ *No active episode download in this chat.*'
                    }, { quoted: msg });
                }
                task.cancelled = true;
                return await socket.sendMessage(sender, {
                    text: '🛑 *Stopping bulk episode download after current episode...*'
                }, { quoted: msg });
            }

            // ── 2. LOAD SERIES INFO & EPISODE BUTTONS ──
            if (command === 'tv_info') {
                const [sKey, idxStr] = args;
                const idx = parseInt(idxStr, 10);
                const cachedSearch = getValidCache(searchCache, sKey);

                if (!cachedSearch || isNaN(idx) || !cachedSearch.results[idx]) {
                    return await socket.sendMessage(sender, {
                        text: `⚠️ *Search session expired!* Please search again using \`${prefix}tv <name>\``
                    }, { quoted: msg });
                }

                const selected = cachedSearch.results[idx];
                await socket.sendMessage(sender, { react: { text: '🔄', key: msg.key } });

                // Memory cache check for this series URL
                let seriesKey = urlKeyCache.get(selected.url);
                let seriesData = seriesKey ? getValidCache(seriesCache, seriesKey) : null;

                if (!seriesData) {
                    const infoApi = `https://apis.davidcyriltech.my.id/movies/info?url=${encodeURIComponent(selected.url)}`;
                    const infoRes = await axios.get(infoApi, { timeout: 15000 });
                    const info = infoRes.data;

                    if (!info?.success || !info?.result) {
                        return await socket.sendMessage(sender, {
                            text: '❌ *Failed to load series details.*'
                        }, { quoted: msg });
                    }

                    const result = info.result;
                    const links = result.downloadLinks || selected.downloadLinks || [];

                    if (links.length === 0) {
                        return await socket.sendMessage(sender, {
                            text: '❌ *No episodes found for this series.*'
                        }, { quoted: msg });
                    }

                    seriesKey = genKey('ep');
                    seriesData = {
                        title: result.title || selected.title,
                        date: result.date || selected.date || 'N/A',
                        thumbnail: result.thumbnail || selected.thumbnail || null,
                        links,
                        url: selected.url,
                        time: Date.now()
                    };

                    setWithLimit(seriesCache, seriesKey, seriesData);
                    setWithLimit(urlKeyCache, selected.url, seriesKey);
                }

                const rows = seriesData.links.map((link, i) => ({
                    title: `Episode ${i + 1}`,
                    description: cleanEpName(link, i),
                    id: `${prefix}tv_dl ${seriesKey} ${i}`
                }));

                const detailBody =
                    `🎬 *${seriesData.title}*\n` +
                    `📅 *Date:* ${seriesData.date}\n` +
                    `🎞️ *Total Episodes:* ${seriesData.links.length}\n\n` +
                    `👇 *Select an episode below or tap Download All*`;

                const buttons = [
                    {
                        name: 'single_select',
                        buttonParamsJson: JSON.stringify({
                            title: `📋 Select Episode (${seriesData.links.length})`,
                            sections: [
                                {
                                    title: seriesData.title.slice(0, 60),
                                    rows
                                }
                            ]
                        })
                    },
                    {
                        name: 'quick_reply',
                        buttonParamsJson: JSON.stringify({
                            display_text: `📥 Download All (${seriesData.links.length} Eps)`,
                            id: `${prefix}tv_all ${seriesKey}`
                        })
                    }
                ];

                await sendInteractiveCard(socket, sender, {
                    imageUrl: seriesData.thumbnail,
                    bodyText: detailBody,
                    footerText: 'VORTEX MD • Cached in Memory',
                    buttons,
                    quoted: msg
                });

                return await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });
            }

            // ── 3. DOWNLOAD SINGLE EPISODE ──
            if (command === 'tv_dl') {
                const [seriesKey, epIdxStr] = args;
                const epIdx = parseInt(epIdxStr, 10);
                const seriesData = getValidCache(seriesCache, seriesKey);

                if (!seriesData || isNaN(epIdx) || !seriesData.links[epIdx]) {
                    return await socket.sendMessage(sender, {
                        text: `⚠️ *Series cache expired!* Please search again using \`${prefix}tv <name>\``
                    }, { quoted: msg });
                }

                const epNum = epIdx + 1;
                await socket.sendMessage(sender, { react: { text: '⏳', key: msg.key } });
                await socket.sendMessage(sender, {
                    text: `⬇️ *Downloading ${seriesData.title} — Episode ${epNum}...*`
                }, { quoted: msg });

                try {
                    await sendSingleEpisode(socket, sender, seriesData.title, seriesData.links[epIdx], epNum, msg);
                    await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });
                } catch (err) {
                    await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                    await socket.sendMessage(sender, {
                        text: `❌ *Episode ${epNum} Download Error:* ${err.message}`
                    }, { quoted: msg });
                }
                return;
            }

            // ── 4. DOWNLOAD ALL EPISODES SEQUENTIALLY ──
            if (command === 'tv_all') {
                const [seriesKey] = args;
                const seriesData = getValidCache(seriesCache, seriesKey);

                if (!seriesData) {
                    return await socket.sendMessage(sender, {
                        text: `⚠️ *Series cache expired!* Please search again using \`${prefix}tv <name>\``
                    }, { quoted: msg });
                }

                if (activeDownloads.has(sender)) {
                    return await socket.sendMessage(sender, {
                        text: `⚠️ *A bulk download is already running in this chat!* Use \`${prefix}tv_stop\` to cancel it.`
                    }, { quoted: msg });
                }

                const taskState = { cancelled: false };
                activeDownloads.set(sender, taskState);

                await socket.sendMessage(sender, { react: { text: '⏳', key: msg.key } });

                await sendInteractiveCard(socket, sender, {
                    imageUrl: null,
                    bodyText:
                        `📥 *Starting Bulk Download*\n\n` +
                        `📺 *Series:* ${seriesData.title}\n` +
                        `🎞️ *Episodes:* 1 to ${seriesData.links.length}\n\n` +
                        `⏳ Episodes will be sent one by one.`,
                    footerText: 'VORTEX MD',
                    buttons: [
                        {
                            name: 'quick_reply',
                            buttonParamsJson: JSON.stringify({
                                display_text: '🛑 Stop Download',
                                id: `${prefix}tv_stop`
                            })
                        }
                    ],
                    quoted: msg
                });

                let successCount = 0;
                let failCount = 0;

                try {
                    for (let i = 0; i < seriesData.links.length; i++) {
                        if (taskState.cancelled) {
                            await socket.sendMessage(sender, {
                                text: `🛑 *Bulk download stopped!* (${successCount}/${seriesData.links.length} episodes sent)`
                            });
                            break;
                        }

                        const epNum = i + 1;
                        try {
                            await sendSingleEpisode(socket, sender, seriesData.title, seriesData.links[i], epNum, null);
                            successCount++;
                        } catch (epErr) {
                            failCount++;
                            await socket.sendMessage(sender, {
                                text: `⚠️ *Skipped Episode ${epNum}:* ${epErr.message}`
                            });
                        }

                        // WhatsApp rate-limit නොවෙන්න episode අතර delay එකක්
                        if (i < seriesData.links.length - 1 && !taskState.cancelled) {
                            await sleep(2500);
                        }
                    }

                    if (!taskState.cancelled) {
                        await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });
                        await socket.sendMessage(sender, {
                            text: `✅ *Bulk Download Completed!*\n\n📺 *${seriesData.title}*\n✔️ Sent: ${successCount}\n❌ Failed: ${failCount}\n\n> *VORTEX MD*`
                        }, { quoted: msg });
                    }
                } finally {
                    activeDownloads.delete(sender);
                }
                return;
            }

            // ── 5. SEARCH TV SERIES (.tv / .series / .tvseries) ──
            const query = args.join(' ').trim();
            if (!query) {
                return await socket.sendMessage(sender, {
                    text: `❌ *Usage:* ${prefix}tvseries <name>\n\n*Example:*\n${prefix}tvseries batman`
                }, { quoted: msg });
            }

            await socket.sendMessage(sender, { react: { text: '🔍', key: msg.key } });

            const normQuery = query.toLowerCase();
            let searchKey = queryKeyCache.get(normQuery);
            let cachedSearch = searchKey ? getValidCache(searchCache, searchKey) : null;

            if (!cachedSearch) {
                const searchApi = `https://apis.davidcyriltech.my.id/movies/search?q=${encodeURIComponent(query)}&limit=5`;
                const searchRes = await axios.get(searchApi, { timeout: 15000 });
                const searchData = searchRes.data;

                if (!searchData?.success || !searchData?.results || searchData.results.length === 0) {
                    await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                    return await socket.sendMessage(sender, {
                        text: `❌ *No results found for:* ${query}`
                    }, { quoted: msg });
                }

                searchKey = genKey('tv');
                cachedSearch = {
                    query,
                    results: searchData.results,
                    time: Date.now()
                };

                setWithLimit(searchCache, searchKey, cachedSearch);
                setWithLimit(queryKeyCache, normQuery, searchKey);
            }

            const results = cachedSearch.results;

            const resultText = results.map((r, i) => {
                const eps = r.downloadLinks?.length || 0;
                return `*${i + 1}.* ${r.title}\n   🎞️ ${eps} episodes | 📅 ${r.date || 'N/A'}`;
            }).join('\n\n');

            const bodyText =
                `🎬 *VORTEX MD | TV Series Search*\n` +
                `🔍 *Query:* ${query}\n\n` +
                `${resultText}\n\n` +
                `👇 *Select a TV Series from the button below*`;

            const rows = results.map((r, i) => ({
                title: r.title.slice(0, 60),
                description: `🎞️ ${r.downloadLinks?.length || 0} episodes | 📅 ${r.date || 'N/A'}`,
                id: `${prefix}tv_info ${searchKey} ${i}`
            }));

            const buttons = [
                {
                    name: 'single_select',
                    buttonParamsJson: JSON.stringify({
                        title: '🎬 Select TV Series',
                        sections: [
                            {
                                title: `Results for "${query.slice(0, 40)}"`,
                                rows
                            }
                        ]
                    })
                }
            ];

            await sendInteractiveCard(socket, sender, {
                imageUrl: results[0]?.thumbnail || null,
                bodyText,
                footerText: 'Powered by VORTEX MD',
                buttons,
                quoted: msg
            });

            await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });

        } catch (err) {
            console.error('TV Series plugin error:', err.message);
            await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(sender, {
                text: `❌ *Error:* ${err.message}`
            }, { quoted: msg });
        }
    }
};
