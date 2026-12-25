'use strict';

const axios = require('axios');
const cheerio = require('cheerio');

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

const UA =
    'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Mobile Safari/537.36';
const FALLBACK_THUMB = 'https://files.catbox.moe/jcx2qo.jpg';

// Auto-map common model prefixes to their GSMArena brand
const BRAND_ALIASES = {
    iphone: 'apple',
    ipad: 'apple',
    galaxy: 'samsung',
    pixel: 'google',
    redmi: 'xiaomi',
    poco: 'xiaomi',
    mi: 'xiaomi',
    nord: 'oneplus',
    rog: 'asus',
    zenfone: 'asus',
    xperia: 'sony',
    moto: 'motorola',
    razr: 'motorola',
    iqoo: 'vivo',
    find: 'oppo',
    reno: 'oppo',
    narzo: 'realme',
    gt: 'realme',
    magic: 'honor',
    camon: 'tecno',
    spark: 'tecno',
    hot: 'infinix',
    note: 'infinix'
};

const brandCache = { at: 0, map: null };
const pageCache = new Map();

// ── GSMArena Scraper Core ──
async function fetchPage(url) {
    const res = await axios.get(url, {
        timeout: 30000,
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }
    });
    return cheerio.load(res.data);
}

function normalizeUrl(input) {
    const s = String(input || '').trim();
    const m = s.match(/([a-z0-9_()\-]+-\d+)(?:\.php)?/i);
    if (!m) return null;
    return `https://www.gsmarena.com/${m[1]}.php`;
}

async function brandMap() {
    if (brandCache.map && Date.now() - brandCache.at < 86400000) return brandCache.map;
    const res = await axios.get('https://www.gsmarena.com/makers.php3', {
        timeout: 30000,
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }
    });
    const map = {};
    const re = /href="?([a-z0-9_()\-]+)-phones-(\d+)\.php/gi;
    let m;
    while ((m = re.exec(String(res.data || '')))) {
        map[m[1].replace(/_/g, ' ').toLowerCase()] = { slug: m[1], id: m[2] };
    }
    brandCache.map = map;
    brandCache.at = Date.now();
    return map;
}

async function brandPagePhones(brand, page) {
    const key = `${brand.slug}-${page}`;
    if (pageCache.has(key)) return pageCache.get(key);

    const url =
        page === 1
            ? `https://www.gsmarena.com/${brand.slug}-phones-${brand.id}.php`
            : `https://www.gsmarena.com/${brand.slug}-phones-f-${brand.id}-0-p${page}.php`;

    const res = await axios.get(url, {
        timeout: 30000,
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
        validateStatus: () => true
    });

    const html = String(res.data || '');
    const phones = [];
    const seen = new Set();
    const re = /href="?([a-z0-9_()\-]+-\d+)\.php/gi;
    let m;
    while ((m = re.exec(html))) {
        const slug = m[1];
        if (slug.includes('-phones-') || seen.has(slug)) continue;
        seen.add(slug);
        phones.push(slug);
    }

    const pages = [1];
    const pre = new RegExp(`${brand.slug}-phones-f-${brand.id}-0-p(\\d+)\\.php`, 'gi');
    while ((m = pre.exec(html))) pages.push(Number(m[1]));

    const out = { phones, maxPage: Math.max(...pages) };
    if (pageCache.size > 200) pageCache.clear();
    pageCache.set(key, out);
    return out;
}

async function searchFirst(query) {
    // Allow direct GSMArena URL
    if (/gsmarena\.com\/[a-z0-9_()\-]+-\d+\.php/i.test(query)) {
        return normalizeUrl(query);
    }

    let tokens = String(query)
        .toLowerCase()
        .replace(/[^a-z0-9+ ]/g, ' ')
        .split(/\s+/)
        .filter(Boolean);

    if (!tokens.length) throw new Error('Phone name cannot be empty.');

    const brands = await brandMap();
    let brand = null;
    let brandWords = 0;

    for (let n = Math.min(3, tokens.length); n >= 1; n--) {
        const key = tokens.slice(0, n).join(' ');
        if (brands[key]) {
            brand = brands[key];
            brandWords = n;
            break;
        }
    }

    // Fallback to brand alias (e.g. "iphone 15 pro" -> "apple iphone 15 pro")
    if (!brand && BRAND_ALIASES[tokens[0]] && brands[BRAND_ALIASES[tokens[0]]]) {
        const mappedBrand = BRAND_ALIASES[tokens[0]];
        brand = brands[mappedBrand];
        tokens = [mappedBrand, ...tokens];
        brandWords = 1;
    }

    if (!brand) {
        throw new Error(`Brand "${tokens[0]}" not found on GSMArena. Please include the brand name (e.g. Samsung, Apple, Xiaomi).`);
    }

    const wanted = tokens.slice(brandWords);
    if (!wanted.length) {
        throw new Error('Please include the phone model name, not just the brand.');
    }

    let best = null;
    const first = await brandPagePhones(brand, 1);
    const maxPage = Math.min(first.maxPage, 15);

    for (let page = 1; page <= maxPage; page++) {
        const { phones } = page === 1 ? first : await brandPagePhones(brand, page);
        for (const slug of phones) {
            const slugTokens = slug.replace(/-\d+$/, '').split('_').slice(brandWords);
            let score = 0;
            for (const w of wanted) {
                if (slugTokens.includes(w)) score++;
            }
            const exact = slugTokens.join(' ') === wanted.join(' ');
            const cand = { slug, score, exact, len: slugTokens.length };

            if (
                !best ||
                cand.score > best.score ||
                (cand.score === best.score && cand.exact && !best.exact) ||
                (cand.score === best.score && cand.exact === best.exact && cand.len < best.len)
            ) {
                best = cand;
            }
        }
        if (best && best.exact) break;
    }

    if (!best || best.score < wanted.length) {
        throw new Error(`Phone "${query}" not found on GSMArena.`);
    }

    return normalizeUrl(best.slug);
}

async function gsmDetail(inputUrl) {
    const url = normalizeUrl(inputUrl);
    if (!url) throw new Error('Invalid GSMArena URL.');

    const $ = await fetchPage(url);
    const name = $('h1.section').first().text().trim() || $('h1').first().text().trim();
    if (!name) throw new Error('Phone specifications not found.');

    let thumbnail =
        $('.specs-photo-main img').attr('src') ||
        $('img[src*="fdn2.gsmarena.com/vv/bigpic/"]').first().attr('src') ||
        null;
    if (thumbnail && thumbnail.startsWith('//')) thumbnail = 'https:' + thumbnail;

    const specs = {};
    $('#specs-list table').each((_, table) => {
        const section = $(table).find('th').first().text().trim();
        if (!section) return;
        const items = {};
        $(table)
            .find('tr')
            .each((__, tr) => {
                const key = $(tr).find('td.ttl').text().replace(/\s+/g, ' ').trim();
                const value = $(tr).find('td.nfo').text().replace(/\s+/g, ' ').trim();
                if (!key || !value || key === '\u00a0') return;
                if (items[key]) items[key] += ' | ' + value;
                else items[key] = value;
            });
        if (Object.keys(items).length) specs[section] = items;
    });

    const highlight = {};
    $('[data-spec]').each((_, el) => {
        const k = $(el).attr('data-spec');
        const v = $(el).text().replace(/\s+/g, ' ').trim();
        if (k && v && !highlight[k]) highlight[k] = v;
    });

    return {
        name,
        thumbnail,
        url,
        specs,
        highlight: {
            display: highlight.displaysize || specs.Display?.Size || null,
            displayType: specs.Display?.Type || null,
            camera: highlight.cam1modules || specs['Main Camera']?.Triple || specs['Main Camera']?.Dual || null,
            selfie: specs['Selfie camera']?.Single || null,
            ram: highlight.ram || specs.Memory?.Internal || null,
            chipset: highlight.chipset || specs.Platform?.Chipset || null,
            os: specs.Platform?.OS || null,
            battery: highlight.batdescription1 || specs.Battery?.Type || null,
            charging: specs.Battery?.Charging || null,
            released: specs.Launch?.Status || specs.Launch?.Announced || null,
            price: specs.Misc?.Price || null
        }
    };
}

// ── Format Full Specifications Text ──
function formatFullSpecs(data) {
    let text = `╭━━━〔 *${data.name.toUpperCase()}* 〕━━━┈\n\n`;
    for (const [section, items] of Object.entries(data.specs)) {
        text += `📌 *${section.toUpperCase()}*\n`;
        for (const [k, v] of Object.entries(items)) {
            text += `• *${k}:* ${v}\n`;
        }
        text += '\n';
    }
    text += `🔗 *Source:* ${data.url}\n> *© VORTEX MD*`;
    return text;
}

// ── Interactive Card & Reply Helpers ──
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

// ── Plugin Export ──
module.exports = {
    command: ['gsm', 'gsmarena', 'phone', 'specs'],
    description: 'Search full phone specifications from GSMArena',

    handler: async ({ socket, msg, sender, from, args, prefix, command }) => {
        const chat = sender || from || msg.key.remoteJid;
        const query = (args || []).join(' ').trim();

        if (!query) {
            return await socket.sendMessage(
                chat,
                {
                    text:
                        `╭━━━〔 *G S M A R E N A  S P E C S* 〕━━━┈\n` +
                        `┃\n` +
                        `┃ 📱 *Usage:* ${prefix}${command} <phone name>\n` +
                        `┃\n` +
                        `┃ *Examples:*\n` +
                        `┃ ${prefix}${command} Samsung S24 Ultra\n` +
                        `┃ ${prefix}${command} iPhone 16 Pro Max\n` +
                        `┃ ${prefix}${command} Redmi Note 13 Pro\n` +
                        `┃\n` +
                        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                        `> *© VORTEX MD*`
                },
                { quoted: msg }
            );
        }

        try {
            await socket.sendMessage(chat, { react: { text: '🔍', key: msg.key } });

            const url = await searchFirst(query);
            const data = await gsmDetail(url);
            const h = data.highlight;

            const summaryBody =
                `╭━━━〔 *📱 ${data.name}* 〕━━━┈\n` +
                `┃\n` +
                (h.released ? `┃ 📅 *Status:* ${h.released}\n` : '') +
                (h.display ? `┃ 📲 *Display:* ${h.display}\n` : '') +
                (h.chipset ? `┃ ⚙️ *Chipset:* ${h.chipset}\n` : '') +
                (h.os ? `┃ 🤖 *OS:* ${h.os}\n` : '') +
                (h.ram ? `┃ 💾 *Memory:* ${h.ram}\n` : '') +
                (h.camera ? `┃ 📸 *Main Cam:* ${h.camera}\n` : '') +
                (h.battery ? `┃ 🔋 *Battery:* ${h.battery}\n` : '') +
                (h.charging ? `┃ ⚡ *Charging:* ${h.charging}\n` : '') +
                (h.price ? `┃ 💰 *Price:* ${h.price}\n` : '') +
                `┃ 🔗 *Link:* ${data.url}\n` +
                `┃\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━┈\n\n` +
                `👇 *Tap below for complete specifications*`;

            const cardMsgId = await sendInteractiveCard(socket, chat, msg, {
                imageUrl: data.thumbnail || FALLBACK_THUMB,
                bodyText: summaryBody,
                footerText: '© POWERED BY VORTEX MD',
                buttons: [
                    {
                        name: 'quick_reply',
                        buttonParamsJson: JSON.stringify({
                            display_text: '📋 Full Specifications',
                            id: 'gsm_full_specs'
                        })
                    }
                ]
            });

            await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });

            // Listener for "Full Specifications" button
            const specHandler = async (msgData) => {
                const reply = msgData.messages?.[0];
                if (!reply?.message || reply.key?.remoteJid !== chat) return;

                const choice = parseButtonReply(reply, cardMsgId);
                if (choice !== 'gsm_full_specs' && choice.toLowerCase() !== 'full') return;

                socket.ev.off('messages.upsert', specHandler);
                await socket.sendMessage(chat, { react: { text: '📋', key: reply.key } });
                await socket.sendMessage(chat, { text: formatFullSpecs(data) }, { quoted: reply });
            };

            socket.ev.on('messages.upsert', specHandler);
            setTimeout(() => socket.ev.off('messages.upsert', specHandler), 5 * 60 * 1000);
        } catch (err) {
            console.error('[GSMARENA ERROR]', err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                chat,
                { text: `❌ *GSMArena Error:* ${err.message}` },
                { quoted: msg }
            );
        }
    }
};
