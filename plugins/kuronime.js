const crypto = require('node:crypto');
const { generateWAMessageFromContent, proto, prepareWAMessageMedia } = require('baileys');

const BASE = 'https://kuronime.sbs';
const SOURCES_API = 'https://animeku.org/api/v9/sources';
const PLAYER_ORIGIN = 'https://player.animeku.org';
const AES_PASSPHRASE = '3&!Z0M,VIZ;dZW==';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const DEFAULT_THUMB = 'https://u.pone.rs/gccdpruz.jpg';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function decodeEntities(text) {
    return String(text)
        .replace(/&#038;|&amp;/g, '&')
        .replace(/&#039;|&#39;|&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&#8211;/g, '-')
        .replace(/&#8217;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function absoluteUrl(value, base = BASE) {
    try {
        return new URL(decodeEntities(value), base).href;
    } catch {
        return null;
    }
}

function unique(items) {
    return [...new Set(items.filter(Boolean))];
}

function slugToTitle(url) {
    try {
        const pathname = new URL(url).pathname.replace(/^\/+|\/+$/g, '');
        const last = pathname.split('/').pop() || pathname;
        return last
            .replace(/^nonton-/i, '')
            .replace(/-/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase())
            .trim();
    } catch {
        return url;
    }
}

async function request(url, options = {}) {
    const {
        method = 'GET',
        headers = {},
        body,
        timeout = 20000,
        retries = 3,
    } = options;

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
            const response = await fetch(url, {
                method,
                headers: {
                    'User-Agent': UA,
                    Accept: 'text/html,application/json,application/vnd.apple.mpegurl,*/*',
                    'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
                    ...headers,
                },
                body,
                signal: controller.signal,
                redirect: 'follow',
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status} for ${url}`);
            }
            return await response.text();
        } catch (error) {
            lastError = error;
            if (attempt < retries) {
                await sleep(400 * (attempt + 1));
            }
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastError;
}

function evpBytesToKey(passphrase, salt, keyLength, ivLength) {
    let derived = Buffer.alloc(0);
    let block = Buffer.alloc(0);
    const password = Buffer.from(passphrase, 'utf8');

    while (derived.length < keyLength + ivLength) {
        block = crypto
            .createHash('md5')
            .update(Buffer.concat([block, password, salt]))
            .digest();
        derived = Buffer.concat([derived, block]);
    }

    return {
        key: derived.subarray(0, keyLength),
        iv: derived.subarray(keyLength, keyLength + ivLength),
    };
}

function decryptPayload(encryptedBase64) {
    if (!encryptedBase64) return null;

    const container = JSON.parse(Buffer.from(encryptedBase64, 'base64').toString('utf8'));
    const salt = Buffer.from(container.s || '', 'hex');
    const { key, iv: derivedIv } = evpBytesToKey(AES_PASSPHRASE, salt, 32, 16);
    const iv = container.iv ? Buffer.from(container.iv, 'hex') : derivedIv;

    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    const plaintext = Buffer.concat([
        decipher.update(Buffer.from(container.ct, 'base64')),
        decipher.final(),
    ]);

    return JSON.parse(plaintext.toString('utf8'));
}

function extractSourcesBlob(html) {
    const patterns = [
        /var\s+_0x[0-9a-f]+\s*=\s*"([A-Za-z0-9+/=]{60,})"/i,
        /xenHash[\s\S]{0,200}?=\s*"([A-Za-z0-9+/=]{60,})"/i,
    ];
    for (const pattern of patterns) {
        const match = html.match(pattern);
        if (match) return match[1];
    }
    throw new Error('Source blob not found on episode page.');
}

function extractEpisodeNumber(url) {
    const match = url.match(/episode[-\s]?(\d+)/i);
    return match ? Number(match[1]) : null;
}

function extractSeriesName(html) {
    const match = html.match(/var\s+serine\s*=\s*'([^']+)'/);
    return match ? decodeEntities(match[1]) : null;
}

function extractOgImage(html) {
    const match = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    return match ? absoluteUrl(match[1]) : null;
}

function parseMasterPlaylist(playlist, baseUrl) {
    const lines = playlist.split(/\r?\n/);
    const variants = [];

    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index].trim();
        if (!line.startsWith('#EXT-X-STREAM-INF')) continue;

        const resolutionMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
        const bandwidthMatch = line.match(/BANDWIDTH=(\d+)/i);
        const next = lines[index + 1];

        if (!next || next.trim().startsWith('#')) continue;

        const url = absoluteUrl(next.trim(), baseUrl);
        if (!url) continue;

        variants.push({
            label: resolutionMatch ? `${resolutionMatch[1]}x${resolutionMatch[2]}` : null,
            width: resolutionMatch ? Number(resolutionMatch[1]) : null,
            height: resolutionMatch ? Number(resolutionMatch[2]) : null,
            bandwidth: bandwidthMatch ? Number(bandwidthMatch[1]) : null,
            url,
        });
    }

    return variants;
}

async function fetchPlaylistDetails(masterUrl, retries = 3) {
    const result = { master: masterUrl, variants: [] };
    if (!masterUrl) return result;

    try {
        const playlist = await request(masterUrl, {
            headers: {
                Origin: PLAYER_ORIGIN,
                Referer: `${PLAYER_ORIGIN}/`,
            },
            retries,
        });

        result.variants = parseMasterPlaylist(playlist, masterUrl);
    } catch (error) {
        result.error = error.message;
    }

    return result;
}

function cleanMirrors(decoded) {
    if (!decoded) return null;

    const embed = {};
    const download = {};

    for (const [quality, providers] of Object.entries(decoded.embed || {})) {
        embed[quality] = {};
        for (const [provider, url] of Object.entries(providers || {})) {
            if (url) embed[quality][provider] = url;
        }
    }

    for (const [quality, providers] of Object.entries(decoded.download || {})) {
        download[quality] = {};
        for (const [provider, url] of Object.entries(providers || {})) {
            if (url) download[quality][provider] = url;
        }
    }

    return {
        embed,
        download,
        filelions: decoded.filelions || null,
        blog: decoded.blog || null,
        raw: decoded.raw || null,
    };
}

function extractAnimeLinks(html) {
    return unique(
        [...html.matchAll(/href=["'](https?:\/\/kuronime\.(?:sbs|moe)\/anime\/[^"'?#]+)["']/gi)].map((match) =>
            absoluteUrl(match[1])
        )
    );
}

function extractEpisodeLinks(html) {
    return unique(
        [...html.matchAll(/href=["'](https?:\/\/kuronime\.(?:sbs|moe)\/nonton-[^"'?#]+)["']/gi)].map((match) =>
            absoluteUrl(match[1])
        )
    );
}

async function searchAnime(keyword) {
    const url = `${BASE}/?s=${encodeURIComponent(keyword)}`;
    const html = await request(url);
    return extractAnimeLinks(html);
}

async function latestEpisodes() {
    const html = await request(`${BASE}/`);
    return extractEpisodeLinks(html);
}

async function getAnimeInfo(animeUrl) {
    const url = absoluteUrl(animeUrl);
    const html = await request(url);
    const episodes = extractEpisodeLinks(html)
        .sort((a, b) => (extractEpisodeNumber(a) || 0) - (extractEpisodeNumber(b) || 0));
    const titleMatch = html.match(/<h1[^>]*class="entry-title"[^>]*>([\s\S]*?)<\/h1>/i);
    const title = titleMatch
        ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim())
        : slugToTitle(url);
    const thumbnail = extractOgImage(html) || DEFAULT_THUMB;
    return { title, thumbnail, episodes, url };
}

async function getEpisodeStreams(episodeUrl) {
    const url = absoluteUrl(episodeUrl);
    const html = await request(url);
    const blob = extractSourcesBlob(html);

    const apiResponse = await request(SOURCES_API, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Origin: BASE,
            Referer: `${BASE}/`,
        },
        body: JSON.stringify({ id: blob }),
    });

    const apiData = JSON.parse(apiResponse);
    if (Number(apiData.status) !== 200) {
        throw new Error(`Sources API returned status ${apiData.status}`);
    }

    const hd = decryptPayload(apiData.src);
    const sd = decryptPayload(apiData.src_sd);
    const mirrors = cleanMirrors(decryptPayload(apiData.mirror));

    const hls = await fetchPlaylistDetails(hd?.src || null);
    const hlsSd = sd?.src && sd.src !== hd?.src
        ? await fetchPlaylistDetails(sd.src)
        : null;

    const titleMatch = html.match(/<h1[^>]*class="entry-title"[^>]*>([\s\S]*?)<\/h1>/i);
    const title = titleMatch
        ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim())
        : slugToTitle(url);

    return {
        title,
        anime: extractSeriesName(html) || slugToTitle(url),
        episode: extractEpisodeNumber(url),
        thumbnail: extractOgImage(html) || DEFAULT_THUMB,
        episodeUrl: url,
        hls,
        hlsSd,
        mirrors,
    };
}

// ── Helper: Send Interactive List (Compatible with Official & @dnuzi/baileys) ──
async function sendInteractiveList(socket, sender, quotedMsg, { caption, imageUrl, buttonTitle, sectionTitle, rows }) {
    let headerConfig = { hasMediaAttachment: false };

    if (imageUrl) {
        try {
            const media = await prepareWAMessageMedia(
                { image: { url: imageUrl } },
                { upload: socket.waUploadToServer }
            );
            headerConfig = {
                hasMediaAttachment: true,
                imageMessage: media.imageMessage,
            };
        } catch {
            headerConfig = { hasMediaAttachment: false };
        }
    }

    const interactiveMsg = proto.Message.InteractiveMessage.create({
        body: proto.Message.InteractiveMessage.Body.create({ text: caption }),
        footer: proto.Message.InteractiveMessage.Footer.create({ text: '© POWERED BY VORTEX BOT TEAM' }),
        header: proto.Message.InteractiveMessage.Header.create(headerConfig),
        nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
            buttons: [
                {
                    name: 'single_select',
                    buttonParamsJson: JSON.stringify({
                        title: buttonTitle,
                        sections: [
                            {
                                title: sectionTitle,
                                rows,
                            },
                        ],
                    }),
                },
            ],
        }),
        contextInfo: { mentionedJid: [sender] },
    });

    const fullMsg = generateWAMessageFromContent(
        sender,
        {
            viewOnceMessage: {
                message: {
                    messageContextInfo: {
                        deviceListMetadata: {},
                        deviceListMetadataVersion: 2,
                    },
                    interactiveMessage: interactiveMsg,
                },
            },
        },
        {
            userJid: socket.user.id,
            quoted: quotedMsg,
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
                        attrs: {
                            type: 'native_flow',
                            v: '1',
                        },
                        content: [
                            {
                                tag: 'native_flow',
                                attrs: {
                                    v: '9',
                                    name: 'mixed',
                                },
                            },
                        ],
                    },
                ],
            },
        ],
    });

    return fullMsg.key.id;
}

// ── Helper: Listen for Interactive Selection or Manual Number Reply ──
function registerSelectionListener(socket, sender, menuMsgId, onSelect, timeoutMs = 300000) {
    const listener = async (msgData) => {
        const reply = msgData.messages?.[0];
        if (!reply?.message || !reply.key?.remoteJid) return;
        if (reply.key.remoteJid !== sender) return;

        const message = reply.message.ephemeralMessage?.message || reply.message;
        let selected = '';

        if (message.interactiveResponseMessage?.nativeFlowResponseMessage) {
            const stanzaId = message.interactiveResponseMessage.contextInfo?.stanzaId;
            if (!stanzaId || stanzaId === menuMsgId) {
                try {
                    const params = JSON.parse(message.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
                    selected = String(params.id || params.rowId || '').trim();
                } catch {}
            }
        } else if (message.extendedTextMessage?.contextInfo?.stanzaId === menuMsgId) {
            selected = (message.conversation || message.extendedTextMessage?.text || '').trim();
        }

        if (!selected) return;

        const handled = await onSelect(selected, reply);
        if (handled) {
            socket.ev.off('messages.upsert', listener);
        }
    };

    socket.ev.on('messages.upsert', listener);
    const timer = setTimeout(() => socket.ev.off('messages.upsert', listener), timeoutMs);
    if (timer.unref) timer.unref();
}

// ── Format & Send Episode Stream + Mirror Links ──
async function sendEpisodeResult(socket, sender, quotedMsg, episodeUrl) {
    await socket.sendMessage(sender, { react: { text: '⏳', key: quotedMsg.key } });

    try {
        const data = await getEpisodeStreams(episodeUrl);

        let text = `━━━[ 🍥 *KURONIME STREAM* 🍥 ]━━━╮\n\n`;
        text += `📌 *Title:* ${data.title}\n`;
        if (data.episode) text += `🎬 *Episode:* ${data.episode}\n`;
        text += `🔗 *Page:* ${data.episodeUrl}\n`;

        // HLS HD Streams
        if (data.hls?.variants?.length) {
            text += `\n📡 *HLS Streams (HD):*\n`;
            for (const v of data.hls.variants) {
                const label = v.height ? `${v.height}p` : (v.label || 'Auto');
                text += `• *${label}:* ${v.url}\n`;
            }
        } else if (data.hls?.master) {
            text += `\n📡 *HLS Master (HD):*\n• ${data.hls.master}\n`;
        }

        // HLS SD Stream
        if (data.hlsSd?.master) {
            text += `\n📡 *HLS Stream (SD):*\n• ${data.hlsSd.master}\n`;
        }

        // Download Mirrors
        const dlMirrors = data.mirrors?.download || {};
        const dlQualities = Object.keys(dlMirrors).filter((q) => Object.keys(dlMirrors[q] || {}).length > 0);
        if (dlQualities.length > 0) {
            text += `\n⬇️ *Download Mirrors:*\n`;
            for (const q of dlQualities) {
                text += `\n*[${q}]*\n`;
                for (const [provider, link] of Object.entries(dlMirrors[q])) {
                    text += `• ${provider}: ${link}\n`;
                }
            }
        } else {
            // Fallback to Embed Mirrors if Download Mirrors are empty
            const embedMirrors = data.mirrors?.embed || {};
            const embedQualities = Object.keys(embedMirrors).filter((q) => Object.keys(embedMirrors[q] || {}).length > 0);
            if (embedQualities.length > 0) {
                text += `\n▶️ *Embed Mirrors:*\n`;
                for (const q of embedQualities) {
                    text += `\n*[${q}]*\n`;
                    for (const [provider, link] of Object.entries(embedMirrors[q])) {
                        text += `• ${provider}: ${link}\n`;
                    }
                }
            }
        }

        if (data.mirrors?.filelions) {
            text += `\n🦁 *FileLions:* ${data.mirrors.filelions}\n`;
        }

        text += `\n╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

        try {
            await socket.sendMessage(
                sender,
                { image: { url: data.thumbnail }, caption: text },
                { quoted: quotedMsg }
            );
        } catch {
            await socket.sendMessage(sender, { text }, { quoted: quotedMsg });
        }

        await socket.sendMessage(sender, { react: { text: '✅', key: quotedMsg.key } });
    } catch (err) {
        console.error('Kuronime Episode Error:', err.message);
        await socket.sendMessage(sender, { react: { text: '❌', key: quotedMsg.key } });
        await socket.sendMessage(
            sender,
            { text: `❌ *Failed to fetch episode streams:* ${err.message}` },
            { quoted: quotedMsg }
        );
    }
}

// ── Send Anime Episode List Menu ──
async function sendAnimeEpisodesMenu(socket, sender, quotedMsg, animeUrl) {
    await socket.sendMessage(sender, { react: { text: '⏳', key: quotedMsg.key } });

    try {
        const info = await getAnimeInfo(animeUrl);

        if (!info.episodes.length) {
            await socket.sendMessage(sender, { react: { text: '❌', key: quotedMsg.key } });
            return await socket.sendMessage(
                sender,
                { text: '❌ *No episodes found for this anime.*' },
                { quoted: quotedMsg }
            );
        }

        // Show latest 35 episodes in dropdown so WhatsApp doesn't reject large lists
        const displayEpisodes = info.episodes.length > 35
            ? info.episodes.slice(-35)
            : info.episodes;

        const rows = displayEpisodes.map((epUrl, idx) => {
            const epNum = extractEpisodeNumber(epUrl);
            const globalIndex = info.episodes.indexOf(epUrl) + 1;
            return {
                title: epNum ? `Episode ${epNum}` : `Episode ${globalIndex}`,
                description: slugToTitle(epUrl).slice(0, 60),
                id: `ep_${globalIndex}`,
            };
        });

        const caption = `━━━[ 🍥 *KURONIME EPISODES* 🍥 ]━━━╮\n\n` +
            `📌 *Anime:* ${info.title}\n` +
            `🎞️ *Total Episodes:* ${info.episodes.length}\n` +
            `🔗 *URL:* ${info.url}\n\n` +
            `Select an episode from the menu below (or reply with the episode index 1-${info.episodes.length}).\n\n` +
            `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

        const menuMsgId = await sendInteractiveList(socket, sender, quotedMsg, {
            caption,
            imageUrl: info.thumbnail,
            buttonTitle: '📺 Select Episode',
            sectionTitle: 'AVAILABLE EPISODES',
            rows,
        });

        await socket.sendMessage(sender, { react: { text: '✅', key: quotedMsg.key } });

        registerSelectionListener(socket, sender, menuMsgId, async (selected, replyMsg) => {
            const match = selected.match(/^(?:ep_)?(\d+)$/i);
            if (!match) return false;
            const index = Number(match[1]) - 1;
            if (index < 0 || index >= info.episodes.length) return false;

            await sendEpisodeResult(socket, sender, replyMsg, info.episodes[index]);
            return true;
        });
    } catch (err) {
        console.error('Kuronime Anime Error:', err.message);
        await socket.sendMessage(sender, { react: { text: '❌', key: quotedMsg.key } });
        await socket.sendMessage(
            sender,
            { text: `❌ *Failed to fetch episodes:* ${err.message}` },
            { quoted: quotedMsg }
        );
    }
}

const plugin = {
    command: ['kuronime', 'kuro', 'kn'],
    description: 'Search and stream anime from Kuronime',
    ownerOnly: false,

    handler: async ({ socket, msg, sender, args, prefix }) => {
        try {
            const input = args.join(' ').trim();

            if (!input) {
                return await socket.sendMessage(
                    sender,
                    {
                        text: `━━━[ 🍥 *KURONIME DOWNLOADER* 🍥 ]━━━╮\n\n` +
                            `*Usage:*\n` +
                            `• ${prefix}kuronime <anime name>\n` +
                            `• ${prefix}kuronime latest\n` +
                            `• ${prefix}kuronime <anime url>\n` +
                            `• ${prefix}kuronime <episode url>\n\n` +
                            `*Examples:*\n` +
                            `• ${prefix}kuro Ao Ashi\n` +
                            `• ${prefix}kuro latest\n\n` +
                            `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`,
                    },
                    { quoted: msg }
                );
            }

            // 1. Direct Episode URL
            if (/^https?:\/\/kuronime\.(?:sbs|moe)\/nonton-/i.test(input)) {
                return await sendEpisodeResult(socket, sender, msg, input);
            }

            // 2. Direct Anime URL
            if (/^https?:\/\/kuronime\.(?:sbs|moe)\/anime\//i.test(input)) {
                return await sendAnimeEpisodesMenu(socket, sender, msg, input);
            }

            // 3. Latest Episodes Mode
            if (input.toLowerCase() === 'latest' || input.toLowerCase() === 'new') {
                await socket.sendMessage(sender, { react: { text: '⏳', key: msg.key } });
                const eps = (await latestEpisodes()).slice(0, 20);

                if (!eps.length) {
                    await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                    return await socket.sendMessage(sender, { text: '❌ *No latest episodes found.*' }, { quoted: msg });
                }

                const rows = eps.map((epUrl, idx) => ({
                    title: `${idx + 1}. ${slugToTitle(epUrl).slice(0, 50)}`,
                    description: 'Tap to get HLS & Download links',
                    id: `latest_${idx + 1}`,
                }));

                const caption = `━━━[ 🍥 *KURONIME LATEST* 🍥 ]━━━╮\n\n` +
                    `🔥 *Latest Episodes (${eps.length})*\n` +
                    `Select an episode from the menu below.\n\n` +
                    `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

                const menuMsgId = await sendInteractiveList(socket, sender, msg, {
                    caption,
                    imageUrl: DEFAULT_THUMB,
                    buttonTitle: '🔥 Latest Episodes',
                    sectionTitle: 'RECENT RELEASES',
                    rows,
                });

                await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });

                registerSelectionListener(socket, sender, menuMsgId, async (selected, replyMsg) => {
                    const match = selected.match(/^(?:latest_)?(\d+)$/i);
                    if (!match) return false;
                    const idx = Number(match[1]) - 1;
                    if (idx < 0 || idx >= eps.length) return false;

                    await sendEpisodeResult(socket, sender, replyMsg, eps[idx]);
                    return true;
                });
                return;
            }

            // 4. Search Anime Mode
            await socket.sendMessage(sender, { react: { text: '🔍', key: msg.key } });
            const results = (await searchAnime(input)).slice(0, 15);

            if (!results.length) {
                await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                return await socket.sendMessage(
                    sender,
                    { text: `❌ *No anime found for:* ${input}` },
                    { quoted: msg }
                );
            }

            const rows = results.map((animeUrl, idx) => ({
                title: `${idx + 1}. ${slugToTitle(animeUrl).slice(0, 50)}`,
                description: 'Tap to view episodes',
                id: `anime_${idx + 1}`,
            }));

            const caption = `━━━[ 🍥 *KURONIME SEARCH* 🍥 ]━━━╮\n\n` +
                `🔍 *Query:* ${input}\n` +
                `📦 *Results:* ${results.length}\n\n` +
                `Select an anime from the list below.\n\n` +
                `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`;

            const menuMsgId = await sendInteractiveList(socket, sender, msg, {
                caption,
                imageUrl: DEFAULT_THUMB,
                buttonTitle: '🍥 Select Anime',
                sectionTitle: 'SEARCH RESULTS',
                rows,
            });

            await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });

            registerSelectionListener(socket, sender, menuMsgId, async (selected, replyMsg) => {
                const match = selected.match(/^(?:anime_)?(\d+)$/i);
                if (!match) return false;
                const idx = Number(match[1]) - 1;
                if (idx < 0 || idx >= results.length) return false;

                await sendAnimeEpisodesMenu(socket, sender, replyMsg, results[idx]);
                return true;
            });
        } catch (error) {
            console.error('Kuronime Plugin Error:', error);
            await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                sender,
                { text: `❌ *Error:* ${error.message}` },
                { quoted: msg }
            );
        }
    },
};

module.exports = plugin;
