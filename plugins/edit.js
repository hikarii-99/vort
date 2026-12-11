const axios = require('axios');
const crypto = require('crypto');

let baileys;
try {
    baileys = require('baileys');
} catch {
    baileys = require('@dnuzi/baileys');
}
const { downloadContentFromMessage } = baileys;

const BASE = 'https://clotheschange.ai';
const REFERER = 'https://clotheschange.ai/ai-photo-editor';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';

const TIMEOUT_GENERASI_MS = 180_000;
const POLL_MS = 3_000;
const JEDA_UNDUH_MS = 1_500;
const POLL_MAKS_MS = 120_000;
const GALAT_POLL_MAKS = 3;
const PERCOBAAN_UNDUH = 3;
const PAGE_SIZE_HISTORY = 50;

const PERCOBAAN_IDENTITAS = 8;
const BATAS_WAKTU_IDENTITAS_MS = 45_000;
const PARK_IDENTITY_MS = 5 * 60 * 1000;

const PRIVATE_KEY_DER_B64 =
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDCNDgxYbbANun4AsXaB8c12HtEPz9w7dnjGwWrWWXv5ozXc9Wxb86k0ka5I1j5hKftRcDHYGcdXGBcPQFK1ReOsosOsoJPZkSuwYONk39O3CHaRls+Fy93+HKlEafafhGdFOeEMAoMty4matKi7XVuVryh1NyPBAoSwLzGTl31VNkfLlX8+pxG8LMDSH6G78HivdnhGXotGmlXiBXZ3KzYYT6cjJpapQyF7Dzg2k+5vxJ5DOSQFGahz0X6aD2ITVBg9YhtUcv/wOWgbdlz5vKCJhswEGu0q8jcWrKyNnt4j1dg5smzFF7RxN879w/PuByCciFDk/Th55YUnbX3YRcjAgMBAAECggEACRX8sQwYyupmzOSC/DM+oJLLGu4jROB5QApXcWUCg2mpGjrAUIe3cSJTY723H8loj+MiZKbqfBxXzR5KOAWQj2u5XMvWPpUSzo2diYX76qUa7QWQpu7abjBQsM9gJ9/xFAUn2xk3nHuvgZBK4DY1jHQraXOLiXdkv0GG3iJJfBJSI2+KgB3R9sAj8h3jTo0ezPzANwOUkZDwIxhvoaczc8rFP0FAWHcXuCFiu2Y60U3AxObq5Wr+Oq45+zYoxlX0nDOYtwGJWtVzYLwJ8RQIjcUGh9ksZeNfoJkAdK9QF+tmZquA4MqDfK0g5ziBz5mgdvzCcCWXSHik6+iBPxBvjQKBgQDjMcRjGmIUAYCZ47YbcfCmyWLpbUg6vmTpDkl6+fF5rs0U/aQtrD/5NdaBWO6kLRJQZjqcEo2ZJJKwVj3rPr89H0nxAsF9XzBS45zsg4JBQ4eGzAal4YYSadiT+2th3E4AAx95lS/S0zEYEQjXeIs8N8BWYAJjfDx2yiJnkNtvTwKBgQDa06fSUvaJlljCeqIzgrmOObCrJV2zuXKUTrUIffgMfgo+oXfsvVvjzR5/K5wOcV36OQf8O/eEspd3QWH4TCNOuzspqFrCO4cppceBCzlge4/Ymaona/FOazhEVuFpL8ISqRwxPe9SaTNdt1RiN3et78fskmJfgWvxFnVdjGmF7QKBgDSTSb0dV+EFT/tMxNGpFmWiaO9XyMU/Vh7QnZSFzqm4F+FpqNqg59UF7nPUXrVDcN+GKL4BVR9BZWjFLGMKDDtayEOrvZcDti0YWzIoZLYxqGU7RbaRb/NG50WngvwMfUhncJs0OPLyyIOnPYKPdLkkta/HXAYls+BRepC45u7lAoGAMOVidoi7Nfs2Uh585+2p8LHLXDK5QVOK2sDLit468u+m8l+6IFgflENdMSVZdZC3YxYjRqVPpYMSfT9K2OSKbyk/CwvnW8dZaGD2t0r+wyRY/Bk6AB0Kim9C32Jac9qMDwdimU4xj8SaCbLRVDD4uRD/J0l+WcDdkb1m9ERPv/ECgYEAx0dWw6J+XY031bEPW+WQjVKvM4OyxgXbeWPhCWgm+C0P2DB8uPKybPVwmf+8/uijiUkJXLJCfXWAMUaZl/1LfWutjh1nNWQb3rKN2H7GvuOiJ6NLIcA8oUhZoJ34vcVkEeCRRbs3ZMBhGbc9AoruQvFQg5UJ0NMN5gLjnvqVmD0=';

const IDENTITAS = [
    '26b480292c72b05134c2a9b50cd01cae',
    '9a8c5d42d56cd7e349eec370765ba254',
    '3edc1882fd6fce16e01ac9aee68c110c',
    '042b0685d9cdb5046b3b9c62bc437618',
    '181024a3e31c53f97ca1619125425c38',
    'd5f6f36be43ef3758e4c8c42f779327a',
    'c90ce490c4bbcc7373f9f40213ef5607',
    'bc6ecb728aa559576b547433e58c06e0',
    '65cd94f34368362117da08daa3532ed0',
    '770f5c5d829bed2577d6b0a6d95e51da',
    '28ce8d0fcc22401fa26213ede86e5b42',
    '803e6c7028ece52e23ecf33212eadf09',
    '6a8a613722574163468f64f5e5b19638',
    '62a69decc7b3d99f1e531d4cc72a0d68',
    '201bc31cc1fc79b78e04d89db8fa64d3',
    '7e34efc3857592ad042b6bc14bb25139',
    '6b552870557b1d49a2117a4199ed0f2c',
    'ddd5c7d0b25affd43ce54c0a6bca6217',
    '5044063b47072a0b58629043e5d25880',
    'ac74cd15b4b098454e6d829f7510fd02',
    'aa22ac55f6acd832f6cb92ecb99be745',
    '8b118965beec2f28077b1351d1a5ed54',
    'f8918df8b5244371008b43a7a5634a2e',
    '213da47362ee8f3985d55fb1dd45145e',
    '265add8a9b41cdc2834274b6fc62710c',
    '721047f75e7be81ed3c1c2019a1f07be',
    'a6a0d372467269ae3a0edf92961df4bc',
    '5769fa666008deff57005d330509b8a6',
    'ec2cfb24070213411b4c353a46a20e41',
    '11046192dcb664311cb2a6b916317972',
    'ba1246b48f0534d9c1018894741c290c',
    '5f505ef179b94f166970b6292450aa35',
    'e03dcc9fb64efad70bd0228a965bc46f',
    'f99e67dc45f215d7ae5abcf25d2b8257',
    'f4ff44ff903cf1141735954be8b9810b',
    '48ed684f2b2d71d438657b937cf083d3',
    '7d89354b09ca94ee1a931b813df6248a',
    'c97b349652d181ad2780cb9e1b9f4379',
    '371989b75f73e2edd65e48bbc26b11a8',
    'ff4f9f32c6c6aa1721d94674d10475cd',
    '906e3dce0bb7ab2e4f9ff5154dc55e16',
    '62808db2b2f570a743afff2de3994138',
    '3a9e214371b20d9300855616897a5cfd',
    'c49b9b3719a2c5a8d7ebde3532e2ffa1',
    '695785104cd84e21fa540a71eeb13db1',
    'c46559fa4e96abfc84a512448c81fab8',
    '14db82544c6b3d91db0ff4d5bd47ecff',
    '73dc4223b53946f8a979640e26b5c25e',
    'cace2f6712ecb072dc92d5a0705ffe92',
    '45daab36534d692f97e48ce5730a9e8c'
];

// ── Identity Pool (LRU + Cooldown) ──
const pool = {
    status: IDENTITAS.map(() => ({ cooldownUntil: 0, lastUsed: 0 })),
    seq: 0,

    pick() {
        const now = Date.now();
        let bestIdx = -1;
        let minUsed = Infinity;

        for (let i = 0; i < this.status.length; i++) {
            const s = this.status[i];
            if (s.cooldownUntil <= now && s.lastUsed < minUsed) {
                minUsed = s.lastUsed;
                bestIdx = i;
            }
        }
        if (bestIdx === -1) return null;
        this.seq += 1;
        this.status[bestIdx].lastUsed = this.seq;
        return bestIdx;
    },

    success(i) {
        this.status[i].cooldownUntil = 0;
    },

    park(i, ms) {
        this.status[i].cooldownUntil = Date.now() + ms;
    }
};

const privateKeyObj = crypto.createPrivateKey({
    key: Buffer.from(PRIVATE_KEY_DER_B64, 'base64'),
    format: 'der',
    type: 'pkcs8'
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function detectMime(buf) {
    if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { mime: 'image/png', suffix: 'png' };
    }
    if (
        buf.length >= 12 &&
        buf.toString('ascii', 0, 4) === 'RIFF' &&
        buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
        return { mime: 'image/webp', suffix: 'webp' };
    }
    return { mime: 'image/jpeg', suffix: 'jpg' };
}

function shouldRotateIdentity(msg = '') {
    const p = String(msg).toLowerCase();
    return (
        p.includes('code 601') ||
        p.includes('code 633') ||
        p.includes('need login') ||
        p.includes('need_login')
    );
}

function baseHeaders(identity) {
    return {
        'X-Identity-Id': identity,
        Referer: REFERER,
        'User-Agent': UA
    };
}

function checkResponse(res, stage) {
    const data = res.data;
    const isObj = data && typeof data === 'object' && !Buffer.isBuffer(data);
    const code = isObj && typeof data.code === 'number' ? data.code : null;

    if (res.status < 400 && (code === null || code === 0)) {
        return res;
    }

    const msg =
        (isObj && (data.message || data.error)) ||
        (typeof data === 'string' && data) ||
        'empty body';
    const codeTag = code !== null ? ` code ${code}` : '';
    throw new Error(`clotheschange ${stage} ${res.status}${codeTag}: ${msg}`);
}

function decryptSecret(encryptedBase64) {
    const encrypted = Buffer.from(encryptedBase64.trim(), 'base64');
    return crypto.privateDecrypt(
        {
            key: privateKeyObj,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256'
        },
        encrypted
    );
}

function signRequest(secretBuf, method, reqPath, bodyStr, identity, ts) {
    const bodyHash = crypto.createHash('sha256').update(bodyStr, 'utf8').digest('hex');
    const payload = `${ts}\n${method}\n${reqPath}\n${bodyHash}\n${identity}`;
    return crypto.createHmac('sha256', secretBuf).update(payload, 'utf8').digest('hex');
}

async function getQuotaCooldownMs(identity) {
    try {
        const res = await axios.get(
            `${BASE}/v6.0/api/creation/quota/status?app_code=image_to_image&model_code=clothes_change_ai&output_count=1&has_input_images=true`,
            { headers: baseHeaders(identity), timeout: 15_000, validateStatus: () => true }
        );
        checkResponse(res, 'quota');
        const d = res.data?.data;
        if (!d) return null;

        const remaining = typeof d.free_remaining === 'number' ? d.free_remaining : 1;
        const available = typeof d.free_available === 'boolean' ? d.free_available : true;
        if (available && remaining > 0) return null;

        if (typeof d.reset_at === 'number') {
            const nowSec = Math.floor(Date.now() / 1000);
            const secs = Math.max(60, Math.min(24 * 60 * 60, d.reset_at - nowSec));
            return secs * 1000;
        }
        return null;
    } catch {
        return null;
    }
}

async function fetchSecret(identity) {
    const res = await axios.get(`${BASE}/v6.0/api/creation/image/models`, {
        headers: baseHeaders(identity),
        timeout: 30_000,
        validateStatus: () => true
    });
    checkResponse(res, 'models');
    const encrypted = res.headers['x-next-secret'];
    if (!encrypted) {
        throw new Error('clotheschange models: X-Next-Secret missing');
    }
    return decryptSecret(encrypted);
}

function parseHistoryStatus(json, creationId) {
    const list = json?.data?.list;
    if (!Array.isArray(list)) return { state: 'wait' };

    const item = list.find((i) => i?.creation_id === creationId);
    const task = item?.list?.[0];
    if (!task) return { state: 'wait' };

    const status = typeof task.status === 'number' ? task.status : 0;
    if (status === 2) {
        if (task.result_url) return { state: 'done', url: task.result_url };
        return { state: 'fail', message: 'Empty result_url' };
    }
    if (status < 0) {
        const fc = task.failure_code ? `: ${task.failure_code}` : '';
        return { state: 'fail', message: `Task failed (${status})${fc}` };
    }
    return { state: 'wait' };
}

async function downloadResult(url) {
    let lastErr = new Error('clotheschange result: empty');
    for (let n = 0; n < PERCOBAAN_UNDUH; n++) {
        try {
            const res = await axios.get(url, {
                responseType: 'arraybuffer',
                timeout: TIMEOUT_GENERASI_MS,
                validateStatus: () => true
            });
            if (res.status < 400 && res.data && res.data.byteLength > 0) {
                return Buffer.from(res.data);
            }
            lastErr = new Error(`clotheschange result ${res.status}`);
        } catch (err) {
            lastErr = err;
        }
        if (n + 1 < PERCOBAAN_UNDUH) {
            await sleep(JEDA_UNDUH_MS);
        }
    }
    throw lastErr;
}

async function editWithIdentity(imageBuf, prompt, identity) {
    // 1. Secret
    const secret = await fetchSecret(identity);

    // 2. Presigned upload URL
    const { mime, suffix } = detectMime(imageBuf);
    const upReq = await axios.get(
        `${BASE}/v6.0/api/creation/file/upload/request?count=1&file_suffix=${suffix}`,
        { headers: baseHeaders(identity), timeout: 30_000, validateStatus: () => true }
    );
    checkResponse(upReq, 'upload');
    const uploadUrl = upReq.data?.data?.[0];
    if (!uploadUrl) throw new Error('clotheschange upload: no URL returned');

    // 3. PUT image bytes
    const putRes = await axios.put(uploadUrl, imageBuf, {
        headers: { 'Content-Type': mime },
        timeout: 60_000,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        validateStatus: () => true
    });
    checkResponse(putRes, 'upload-put');

    // 4. Create task with HMAC signature
    const mediaUrl = uploadUrl.split('?')[0];
    const bodyStr = JSON.stringify({
        app_code: 'image_to_image',
        model_code: 'clothes_change_ai',
        media_urls: [mediaUrl],
        user_prompt: prompt,
        output_count: 1,
        token_type: 'free'
    });

    const ts = Math.floor(Date.now() / 1000).toString();
    const sig = signRequest(secret, 'POST', '/v6.0/api/creation/request', bodyStr, identity, ts);

    const createRes = await axios.post(`${BASE}/v6.0/api/creation/request`, bodyStr, {
        headers: {
            ...baseHeaders(identity),
            'Content-Type': 'application/json',
            'X-Timestamp': ts,
            'X-Signature': sig
        },
        timeout: 30_000,
        validateStatus: () => true
    });
    checkResponse(createRes, 'create');

    const creationId = createRes.data?.data?.creation_id;
    if (!creationId) throw new Error('clotheschange create: no creation_id returned');

    // 5. Poll history
    const start = Date.now();
    let consecutiveErrors = 0;

    while (true) {
        try {
            const histRes = await axios.get(
                `${BASE}/v6.0/api/creation/history?page_no=1&page_size=${PAGE_SIZE_HISTORY}`,
                { headers: baseHeaders(identity), timeout: 30_000, validateStatus: () => true }
            );
            checkResponse(histRes, 'history');
            consecutiveErrors = 0;

            const status = parseHistoryStatus(histRes.data, creationId);
            if (status.state === 'done') return await downloadResult(status.url);
            if (status.state === 'fail') throw new Error(status.message);
        } catch (err) {
            if (shouldRotateIdentity(err.message)) throw err;
            consecutiveErrors += 1;
            if (consecutiveErrors >= GALAT_POLL_MAKS) throw err;
        }

        if (Date.now() - start >= POLL_MAKS_MS) {
            throw new Error('clotheschange: generation timed out');
        }
        await sleep(POLL_MS);
    }
}

async function editImage(imageBuf, prompt) {
    const start = Date.now();
    let lastErr = new Error('clotheschange: all identities on cooldown');

    for (let attempt = 0; attempt < PERCOBAAN_IDENTITAS; attempt++) {
        if (Date.now() - start >= BATAS_WAKTU_IDENTITAS_MS) break;

        const idx = pool.pick();
        if (idx === null) break;

        const identity = IDENTITAS[idx];
        try {
            const outBuf = await editWithIdentity(imageBuf, prompt, identity);
            pool.success(idx);
            return outBuf;
        } catch (err) {
            if (!shouldRotateIdentity(err.message)) {
                throw err;
            }
            const cooldownMs = (await getQuotaCooldownMs(identity)) || PARK_IDENTITY_MS;
            pool.park(idx, cooldownMs);
            lastErr = err;
        }
    }

    if (shouldRotateIdentity(lastErr.message)) {
        throw new Error(`Daily free quota exhausted, try again later (${lastErr.message})`);
    }
    throw lastErr;
}

// ── WhatsApp Image Extractor ──
function unwrapMsg(m) {
    let cur = m;
    for (let i = 0; i < 6 && cur; i++) {
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else break;
    }
    return cur;
}

async function getTargetImageBuffer(msg) {
    const unwrapped = unwrapMsg(msg.message);
    let imageObj = unwrapped?.imageMessage || null;

    if (!imageObj) {
        const ctx =
            unwrapped?.extendedTextMessage?.contextInfo ||
            unwrapped?.imageMessage?.contextInfo;
        const quoted = unwrapMsg(ctx?.quotedMessage);
        imageObj = quoted?.imageMessage || null;
    }

    if (!imageObj) return null;

    const stream = await downloadContentFromMessage(imageObj, 'image');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

module.exports = {
    command: ['edit', 'aiedit', 'clothes', 'change'],
    description: 'AI Photo Editor (clotheschange.ai)',
    ownerOnly: false,

    handler: async ({ socket, msg, sender, args, prefix, command }) => {
        try {
            const prompt = args.join(' ').trim();
            if (!prompt) {
                return await socket.sendMessage(
                    sender,
                    {
                        text: `❌ *Usage:* Reply to an image or send an image with caption:\n\`${prefix}${command} <prompt>\`\n\n*Example:*\n\`${prefix}${command} change outfit to black hoodie\``
                    },
                    { quoted: msg }
                );
            }

            const imageBuf = await getTargetImageBuffer(msg);
            if (!imageBuf || imageBuf.length === 0) {
                return await socket.sendMessage(
                    sender,
                    { text: `❌ *Please reply to an image or send an image with \`${prefix}${command} <prompt>\`*` },
                    { quoted: msg }
                );
            }

            await socket.sendMessage(sender, { react: { text: '⏳', key: msg.key } });
            await socket.sendMessage(
                sender,
                { text: `🎨 *Editing image with AI...*\n📝 *Prompt:* ${prompt}` },
                { quoted: msg }
            );

            const editedBuf = await editImage(imageBuf, prompt);

            await socket.sendMessage(
                sender,
                {
                    image: editedBuf,
                    caption: `✨ *AI Photo Edited*\n📝 *Prompt:* ${prompt}\n\n> *VORTEX MD*`
                },
                { quoted: msg }
            );
            await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });
        } catch (err) {
            console.error('❌ [AI Edit] Error:', err.message);
            await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                sender,
                { text: `❌ *AI Edit Failed:* ${err.message}` },
                { quoted: msg }
            );
        }
    }
};
