/**
 * ToolFK Turbo AI Image Generator
 * Creator: IzzXd
 * Base: https://www.toolfk.com/tools/online-turbo-image-generator.html
 * Saluran: https://whatsapp.com/channel/0029VbDyL6d9RZAh3JjEM325
 * Note: pliss guys jangan di klaim 100% buatan lu, lu boleh kok modifikasi trs share lagi tapi tolong jangan ilangin header creator sama ch-nya
 */

const fs = require('fs');
const crypto = require('crypto');

let playwright;
try {
    playwright = require('playwright');
} catch {
    playwright = null;
}

const _p = ["fJMupwGtP5IrlSHzB608x3nEdfsErTvFeMd081GnP5Ap", "w3XyVqs9w32RI6cD+GrEeJYnpgT4PsEolCOiAao8xw=="];
const _k = [0x4d, 0xa1, 0x17, 0xc3, 0x62, 0x9e, 0x0b, 0xf4];

function _ld() {
    const raw = Buffer.from(_p.join(''), 'base64');
    const out = Buffer.alloc(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw[i] ^ _k[i % _k.length];
    return out.toString('utf8');
}

function _hd() {
    try {
        const src = fs.readFileSync(__filename, 'utf8');
        const m = src.match(/^\s*\/\*\*[\s\S]*?\*\//);
        if (!m) return '';
        const keys = ['Creator:', 'Saluran:', 'Note:'];
        const lines = m[0].split('\n').map(l => l.replace(/^\s*\*?\s*/, '').replace(/\s+/g, ''));
        const pick = keys.map(k => lines.find(l => l.startsWith(k)));
        if (pick.some(x => !x)) return '';
        return crypto.createHash('sha256').update(pick.join('')).digest('hex');
    } catch (_) {
        return '';
    }
}

function _ck() {
    const h = _hd();
    if (!h || h !== _ld()) throw new Error('ctx invalid');
}

const TARGET_URL = 'https://www.toolfk.com/tools/online-turbo-image-generator.html';

async function generateTurboImage(prompt) {
    _ck();
    if (!playwright) {
        throw new Error('Playwright is not installed. Run: npm i playwright && npx playwright install chromium');
    }

    const start = Date.now();
    let browser;
    try {
        browser = await playwright.chromium.launch({
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu'
            ]
        });

        const page = await browser.newPage();
        await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(3000);

        const resPromise = page.waitForResponse(
            (r) => r.url().includes('ajax-img-gen'),
            { timeout: 35000 }
        );

        await page.fill('textarea', String(prompt).trim());
        await page.click('button:has-text("Generate"), #generate_btn, .generate-btn, button[type="submit"]');

        const res = await resPromise;
        const json = await res.json();

        if (!json || !json.success || !json.data) {
            throw new Error(json?.message || 'Failed to generate image.');
        }

        const base64Data = String(json.data).replace(/^data:image\/\w+;base64,/, '');
        const buffer = Buffer.from(base64Data, 'base64');

        if (!buffer || buffer.length === 0) {
            throw new Error('Generated image buffer is empty.');
        }

        return {
            buffer,
            time: `${((Date.now() - start) / 1000).toFixed(1)}s`
        };
    } finally {
        if (browser) await browser.close().catch(() => {});
    }
}

module.exports = {
    command: ['gen', 'turbo', 'timg'],
    description: 'Generate AI images using ToolFK Turbo AI',
    ownerOnly: false,

    handler: async ({ socket, msg, sender, args, prefix, command }) => {
        try {
            const prompt = args.join(' ').trim();
            if (!prompt) {
                return await socket.sendMessage(
                    sender,
                    {
                        text: `🎨 *Usage:* \`${prefix}${command} <prompt>\`\n\n*Example:*\n\`${prefix}${command} cyberpunk samurai in neon rain\``
                    },
                    { quoted: msg }
                );
            }

            await socket.sendMessage(sender, { react: { text: '⏳', key: msg.key } });
            await socket.sendMessage(
                sender,
                { text: `🎨 *Generating AI image...*\n📝 *Prompt:* ${prompt}` },
                { quoted: msg }
            );

            const { buffer, time } = await generateTurboImage(prompt);

            await socket.sendMessage(
                sender,
                {
                    image: buffer,
                    caption: `✨ *AI Image Generated*\n📝 *Prompt:* ${prompt}\n⏱️ *Time:* ${time}\n\n> *VORTEX MD*`
                },
                { quoted: msg }
            );

            await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });
        } catch (err) {
            console.error('❌ [GEN] Error:', err.message);
            await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                sender,
                { text: `❌ *Generation Failed:* ${err.message}` },
                { quoted: msg }
            );
        }
    }
};
