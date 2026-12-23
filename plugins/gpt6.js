'use strict';

const https = require('node:https');

const BASE_URL = 'https://allaitools-generate.freemodels.workers.dev';
const CHAT_ENDPOINT = '/api/chat';
const MODEL_ID = 'gpt-6-astra';
const MAX_HISTORY = 10; // Last 5 turns (user + assistant)

const DEFAULT_HEADERS = {
    'Content-Type': 'application/json',
    'User-Agent':
        'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
    Referer: 'https://rusherai.com/chat/mxc2lskl-5x34ee',
    Accept: 'text/event-stream, application/json',
    'Accept-Encoding': 'identity'
};

// Per-chat conversation memory
const chatHistories = new Map();

function httpsPost(url, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const u = new URL(url);

        const req = https.request(
            {
                hostname: u.hostname,
                path: u.pathname + u.search,
                method: 'POST',
                family: 4,
                headers: {
                    ...DEFAULT_HEADERS,
                    ...headers,
                    'Content-Length': Buffer.byteLength(payload)
                },
                timeout: 45000
            },
            (res) => {
                let data = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => (data += chunk));
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: data }));
            }
        );

        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Request timeout'));
        });
        req.write(payload);
        req.end();
    });
}

function parseSSE(raw) {
    let text = '';
    let meta = {};

    for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        try {
            const json = JSON.parse(payload);
            if (json.choices?.[0]?.delta?.content) {
                text += json.choices[0].delta.content;
            } else if (json.choices?.[0]?.message?.content) {
                text += json.choices[0].message.content;
            }
            if (json.model) meta.model = json.model;
            if (json.id) meta.id = json.id;
        } catch {}
    }

    // Fallback if API returned plain JSON instead of SSE
    if (!text && raw.trim().startsWith('{')) {
        try {
            const json = JSON.parse(raw);
            text = json.choices?.[0]?.message?.content || json.response || '';
            if (json.model) meta.model = json.model;
        } catch {}
    }

    return { text: text.trim(), meta };
}

async function askGpt6(prompt, history = []) {
    const messages = [...history, { role: 'user', content: prompt }];

    const body = {
        messages,
        modelId: MODEL_ID,
        thinking: false,
        deepSearch: false,
        stream: true
    };

    const res = await httpsPost(BASE_URL + CHAT_ENDPOINT, body);
    if (res.status !== 200) {
        throw new Error(`API HTTP ${res.status}: ${res.raw.slice(0, 200)}`);
    }

    const parsed = parseSSE(res.raw);
    const reply = parsed.text || res.raw.trim();
    if (!reply) throw new Error('Empty response from API.');

    return {
        model: parsed.meta.model || MODEL_ID,
        response: reply
    };
}

function getQuotedText(msg) {
    const m = msg.message?.ephemeralMessage?.message || msg.message;
    const quoted = m?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted) return '';
    return (
        quoted.conversation ||
        quoted.extendedTextMessage?.text ||
        quoted.imageMessage?.caption ||
        quoted.videoMessage?.caption ||
        ''
    ).trim();
}

module.exports = {
    command: ['gpt6', 'astra', 'gpt6clear'],
    description: 'AI Chat powered by GPT-6 Astra (RusherAI)',

    handler: async ({ socket, msg, sender, from, args, prefix, command }) => {
        const chat = sender || from || msg.key.remoteJid;
        const userKey = `${chat}:${msg.key.participant || chat}`;

        // ── Clear History ──
        if (command === 'gpt6clear' || (args[0] || '').toLowerCase() === 'clear') {
            chatHistories.delete(userKey);
            return await socket.sendMessage(
                chat,
                { text: '🗑️ *GPT-6 chat history cleared!*' },
                { quoted: msg }
            );
        }

        const inputText = (args || []).join(' ').trim();
        const quotedText = getQuotedText(msg);

        let prompt = inputText;
        if (quotedText && inputText) {
            prompt = `Context:\n${quotedText}\n\nQuestion:\n${inputText}`;
        } else if (quotedText && !inputText) {
            prompt = quotedText;
        }

        if (!prompt) {
            return await socket.sendMessage(
                chat,
                {
                    text:
                        `━━━[ 🤖 𝙂𝙋𝙏-6 𝘼𝙎𝙏𝙍𝘼 🤖 ]━━━╮\n\n` +
                        `*Usage:*\n` +
                        `${prefix}gpt6 <your question>\n` +
                        `${prefix}gpt6 clear _(reset memory)_\n\n` +
                        `*Example:*\n` +
                        `${prefix}gpt6 Explain quantum tunneling simply\n\n` +
                        `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`
                },
                { quoted: msg }
            );
        }

        try {
            await socket.sendMessage(chat, { react: { text: '⏳', key: msg.key } });

            const history = chatHistories.get(userKey) || [];
            const result = await askGpt6(prompt, history);

            // Update bounded history
            const updatedHistory = [
                ...history,
                { role: 'user', content: prompt },
                { role: 'assistant', content: result.response }
            ].slice(-MAX_HISTORY);
            chatHistories.set(userKey, updatedHistory);

            await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
            await socket.sendMessage(
                chat,
                {
                    text: `${result.response}\n\n> *VORTEX MD | GPT-6 Astra*`
                },
                { quoted: msg }
            );
        } catch (err) {
            console.error('[GPT6 ERROR]', err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                chat,
                { text: `❌ *GPT-6 Error:* ${err.message}` },
                { quoted: msg }
            );
        }
    }
};
