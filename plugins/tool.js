'use strict';

const crypto = require('node:crypto');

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
const { downloadContentFromMessage } = baileys;

// ── API Configuration ──
const SECRET_WRITECREAM = '8974fe9d9e7a59d3a400e4dc4babde3ee84c98570521f89c4aab0636936b26af';
const SECRET_RUNWAY = '5HvEs9YZ9x7a6zMdGkjzoNettYxF4BUmyyyTHFl1YBU';
const SECRET_QUILLBOT = 'qb_api_G56ZBQRR5xKznEjR_PyLFcCvKbFt71z2';
const TESTER_KEY = '3437a7fcd0156a7f653e5392e8df05946bb93934b69287047f258ecc84ae13ca';

const BASE_URL_IMAGE = 'https://api.unlimimages.online';
const BASE_URL_VIDEO = 'https://api.imagenai.online';
const BASE_URL_EDIT = 'https://api.unlimai.space';
const BASE_URL_UPSCALER = 'https://api.imgupscaler.ai';
const GRADIO_URL = 'https://briaai-bria-rmbg-2-0.hf.space';

const USER_AGENT_PHOTOFLUX = 'PhotoFluxAI/1.0';
const USER_AGENT_BROWSER =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const ASPECT_RATIOS = {
    '1:1': '1:1',
    '16:9': '16:9',
    '9:16': '9:16',
    '4:3': '4:3',
    '3:4': '3:4',
    square: '1:1'
};

const UPSCALER_TYPES = {
    upscale: {
        path: '/api/imgupscaler/v3/ai-image-upscale/create-job',
        servicePath: '/v3/ai-image-upscale/',
        field: 'image-upscale'
    },
    unblur: {
        path: '/api/imgupscaler/v2/ai-image-unblur/create-job',
        servicePath: '/v2/ai-image-unblur/',
        field: 'image-unblur'
    },
    restore: {
        path: '/api/imgupscaler/v2/ai-image-restore/create-job',
        servicePath: '/v2/ai-image-restore/',
        field: 'image-restore'
    },
    enhance: {
        path: '/api/imgupscaler/v2/ai-image-enhance/create-job',
        servicePath: '/v2/ai-image-enhance/',
        field: 'image-enhance'
    },
    denoise: {
        path: '/api/imgupscaler/v1/ai-image-denoise/create-job',
        servicePath: '/v1/ai-image-denoise/',
        field: 'image-denoise'
    }
};

// ── Core Signing & Buffer Helpers ──
function signRequest(payloadString = '', secret = SECRET_WRITECREAM) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomBytes(8).toString('hex');
    const bodyHash = crypto.createHash('sha256').update(payloadString).digest('hex');
    const message = `${timestamp}:${nonce}:${bodyHash}`;
    const signature = crypto.createHmac('sha256', secret).update(message).digest('hex');

    return {
        'Content-Type': 'application/json',
        'X-API-Secret': secret,
        'X-Signature': signature,
        'X-Timestamp': timestamp,
        'X-Nonce': nonce,
        'User-Agent': USER_AGENT_PHOTOFLUX
    };
}

function bufferFromInput(input) {
    if (Buffer.isBuffer(input)) return input;
    if (input instanceof Uint8Array) return Buffer.from(input);
    if (typeof input === 'string') {
        const clean = input.replace(/^data:image\/[a-zA-Z+]+;base64,/, '');
        return Buffer.from(clean, 'base64');
    }
    throw new Error('Unsupported image input format.');
}

function base64FromInput(input) {
    if (typeof input === 'string') {
        return input.replace(/^data:image\/[a-zA-Z+]+;base64,/, '');
    }
    return bufferFromInput(input).toString('base64');
}

function enhancePrompt(idea, mode = 'quality') {
    const m = String(mode || 'quality').toLowerCase();
    const cleanIdea = idea.trim().replace(/^["']+|["']+$/g, '');

    if (m === 'fast') {
        return `${cleanIdea}, centered composition, clean lines, sharp focus, natural lighting, high quality`;
    }
    if (m === 'artistic' || m === 'art') {
        return `${cleanIdea}, masterpiece, expressive brush strokes, vibrant color palette, dynamic composition, emotive atmosphere, highly detailed`;
    }
    if (m === 'anime') {
        return `${cleanIdea}, anime aesthetic, Studio Ghibli style, vibrant colors, expressive character design, dynamic lighting, 8k wallpaper`;
    }
    return `${cleanIdea}, shot on 50mm f1.8 lens, golden hour cinematic lighting, realistic textures, bokeh, depth of field, 8k resolution, photorealistic`;
}

// ── 1. Image Generation ──
async function submitGenerate(prompt, aspectRatio = '1:1') {
    const ratio = ASPECT_RATIOS[aspectRatio] || '1:1';
    const body = JSON.stringify({ prompt, aspect_ratio: ratio });
    const headers = signRequest(body, SECRET_WRITECREAM);

    const res = await fetch(`${BASE_URL_IMAGE}/api/generate`, { method: 'POST', headers, body });
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Generation submit failed: HTTP ${res.status} - ${errText.slice(0, 150)}`);
    }

    const data = await res.json();
    if (!data?.success || !data?.request_id) {
        throw new Error(data?.error || 'Submit returned unsuccessful response.');
    }
    return { requestId: data.request_id };
}

async function checkStatus(requestId) {
    const headers = signRequest('', SECRET_WRITECREAM);
    const res = await fetch(`${BASE_URL_IMAGE}/api/status/${requestId}`, { method: 'GET', headers });
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Status check failed: HTTP ${res.status} - ${errText.slice(0, 150)}`);
    }
    const data = await res.json();
    return {
        status: data.status,
        progress: data.progress,
        imageUrl: data.image_url || null,
        error: data.error || null
    };
}

async function generateImage(prompt, options = {}) {
    const ratio = options.aspectRatio || '1:1';
    const timeoutMs = options.timeoutMs || 180000;
    const pollIntervalMs = options.pollIntervalMs || 2500;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

    const { requestId } = await submitGenerate(prompt, ratio);
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        const statusResult = await checkStatus(requestId);

        if (onProgress && statusResult.progress !== undefined) {
            onProgress(statusResult.progress);
        }
        if (statusResult.status === 'completed' || statusResult.imageUrl) {
            return { success: true, requestId, imageUrl: statusResult.imageUrl };
        }
        if (statusResult.status === 'failed') {
            throw new Error(`Generation failed: ${statusResult.error || 'Unknown error'}`);
        }
    }
    throw new Error('Image generation timed out.');
}

// ── 2. Video Generation ──
async function submitVideo(prompt, options = {}) {
    const imageBase64 = options.imageBase64
        ? base64FromInput(options.imageBase64)
        : options.image
          ? base64FromInput(options.image)
          : null;

    const body = JSON.stringify({
        image_base64: imageBase64,
        prompt,
        device_id: options.deviceId || crypto.randomUUID(),
        is_premium: options.isPremium !== undefined ? Boolean(options.isPremium) : true,
        cpm_tier: options.cpmTier || 1,
        user_email: options.userEmail || 'photoflux_user@gmail.com'
    });

    const headers = signRequest(body, SECRET_RUNWAY);
    headers['X-Tester-Key'] = TESTER_KEY;

    const res = await fetch(`${BASE_URL_VIDEO}/api/generate`, { method: 'POST', headers, body });
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Video submit failed: HTTP ${res.status} - ${errText.slice(0, 150)}`);
    }

    const data = await res.json();
    if (!data?.success || !data?.request_id) {
        throw new Error(data?.error || data?.message || 'Video submit returned unsuccessful response.');
    }
    return { requestId: data.request_id };
}

async function checkVideoStatus(requestId) {
    const headers = signRequest('', SECRET_RUNWAY);
    const res = await fetch(`${BASE_URL_VIDEO}/api/status/${requestId}`, { method: 'GET', headers });
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Video status check failed: HTTP ${res.status} - ${errText.slice(0, 150)}`);
    }
    const data = await res.json();
    return {
        status: data.status,
        progress: data.progress ?? 0,
        videoUrl: data.video_url || null,
        queuePosition: data.queue_position ?? 0,
        queueTotal: data.queue_total ?? 0,
        error: data.error || null
    };
}

async function generateVideo(prompt, options = {}) {
    const timeoutMs = options.timeoutMs || 300000;
    const pollIntervalMs = options.pollIntervalMs || 4000;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

    const { requestId } = await submitVideo(prompt, options);
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        const statusResult = await checkVideoStatus(requestId);

        if (onProgress) {
            onProgress(statusResult.progress, statusResult.status, statusResult.queuePosition);
        }
        if (statusResult.status === 'completed' && statusResult.videoUrl) {
            return { success: true, requestId, videoUrl: statusResult.videoUrl };
        }
        if (statusResult.status === 'failed') {
            throw new Error(`Video generation failed: ${statusResult.error || 'Unknown error'}`);
        }
    }
    throw new Error('Video generation timed out.');
}

// ── 3. Image Upscaler / Enhancer ──
async function submitUpscaleJob(imageInput, options = {}) {
    const buffer = bufferFromInput(imageInput);
    const scaleFactor = String(options.scaleFactor || '4');
    const typeKey = (options.type || 'upscale').toLowerCase();
    const typeConfig = UPSCALER_TYPES[typeKey] || UPSCALER_TYPES.upscale;
    const outputFormat = options.outputFormat || 'png';
    const deviceId = options.deviceId || crypto.randomUUID();

    const blob = new Blob([buffer], { type: 'image/jpeg' });
    const form = new FormData();
    form.append('original_image_file', blob, `image.${outputFormat === 'png' ? 'png' : 'jpg'}`);
    form.append('scale_factor', scaleFactor);
    form.append('upscale_type', typeConfig.field);
    form.append('output_format', outputFormat);

    const res = await fetch(`${BASE_URL_UPSCALER}${typeConfig.path}`, {
        method: 'POST',
        headers: {
            'User-Agent': USER_AGENT_BROWSER,
            'Product-Code': '067003',
            'Product-Serial': deviceId
        },
        body: form
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Upscale submit failed: HTTP ${res.status} - ${errText.slice(0, 150)}`);
    }

    const data = await res.json();
    if (data?.code !== 100000 || !data?.result) {
        throw new Error(data?.message?.en || 'Upscale submit returned error code.');
    }

    return {
        jobId: data.result.job_id,
        outputUrl: Array.isArray(data.result.output_url) ? data.result.output_url[0] : null,
        servicePath: typeConfig.servicePath
    };
}

async function checkUpscaleJob(jobId, servicePath = '/v3/ai-image-upscale/') {
    const deviceId = crypto.randomUUID();
    const cleanPath = servicePath.endsWith('/') ? servicePath : `${servicePath}/`;
    const res = await fetch(`${BASE_URL_UPSCALER}/api/imgupscaler${cleanPath}get-job/${jobId}`, {
        method: 'GET',
        headers: {
            'User-Agent': USER_AGENT_BROWSER,
            'Product-Code': '067003',
            'Product-Serial': deviceId
        }
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Upscale job check failed: HTTP ${res.status} - ${errText.slice(0, 150)}`);
    }

    const data = await res.json();
    const result = data?.result;
    const outputList = result?.output_url || [];
    const outputUrl = Array.isArray(outputList) && outputList.length > 0 ? outputList[0] : null;

    return {
        status: result?.status || (outputUrl ? 'completed' : 'processing'),
        progress: result?.progress ?? (outputUrl ? 100 : 0),
        outputUrl
    };
}

async function upscaleImage(imageInput, options = {}) {
    const timeoutMs = options.timeoutMs || 180000;
    const pollIntervalMs = options.pollIntervalMs || 2500;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

    const submitRes = await submitUpscaleJob(imageInput, options);
    if (submitRes.outputUrl) {
        return { success: true, jobId: submitRes.jobId, imageUrl: submitRes.outputUrl };
    }

    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        const statusRes = await checkUpscaleJob(submitRes.jobId, submitRes.servicePath);

        if (onProgress && statusRes.progress !== undefined) {
            onProgress(statusRes.progress, statusRes.status);
        }
        if (statusRes.outputUrl) {
            return { success: true, jobId: submitRes.jobId, imageUrl: statusRes.outputUrl };
        }
        if (statusRes.status === 'failed') {
            throw new Error('Upscale processing failed.');
        }
    }
    throw new Error('Upscale timed out.');
}

// ── 4. Background Removal (BRIA RMBG 2.0) ──
async function removeBackground(imageInput) {
    const buffer = bufferFromInput(imageInput);
    const blob = new Blob([buffer], { type: 'image/png' });
    const form = new FormData();
    form.append('files', blob, 'image.png');

    const upRes = await fetch(`${GRADIO_URL}/gradio_api/upload`, { method: 'POST', body: form });
    if (!upRes.ok) {
        const errText = await upRes.text().catch(() => '');
        throw new Error(`RMBG upload failed: HTTP ${upRes.status} - ${errText.slice(0, 150)}`);
    }

    const upData = await upRes.json();
    const filePath = Array.isArray(upData) ? upData[0] : null;
    if (!filePath) throw new Error('RMBG upload did not return a file path.');

    const callRes = await fetch(`${GRADIO_URL}/gradio_api/call/image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            data: [{ path: filePath, meta: { _type: 'gradio.FileData' } }]
        })
    });

    if (!callRes.ok) {
        const errText = await callRes.text().catch(() => '');
        throw new Error(`RMBG submit failed: HTTP ${callRes.status} - ${errText.slice(0, 150)}`);
    }

    const callData = await callRes.json();
    const eventId = callData?.event_id;
    if (!eventId) throw new Error('RMBG submit did not return an event ID.');

    const streamRes = await fetch(`${GRADIO_URL}/gradio_api/call/image/${eventId}`);
    if (!streamRes.ok) {
        const errText = await streamRes.text().catch(() => '');
        throw new Error(`RMBG stream failed: HTTP ${streamRes.status} - ${errText.slice(0, 150)}`);
    }

    const streamText = await streamRes.text();
    for (const line of streamText.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        try {
            const payload = JSON.parse(line.slice(6));
            if (Array.isArray(payload) && payload.length > 0) {
                const item = Array.isArray(payload[0]) ? payload[0][0] : payload[0];
                const outUrl =
                    item?.url || (item?.path ? `${GRADIO_URL}/gradio_api/file=${item.path}` : null);
                if (outUrl) return { success: true, imageUrl: outUrl, eventId };
            }
        } catch {}
    }

    throw new Error('RMBG finished without returning an image URL.');
}

// ── 5. AI Image Edit ──
async function editImage(imageInput, prompt, options = {}) {
    const base64List = Array.isArray(imageInput)
        ? imageInput.map((img) => base64FromInput(img))
        : [base64FromInput(imageInput)];

    const body = JSON.stringify({
        images: base64List.map((b64, idx) => ({ image: b64, filename: `image_${idx + 1}.png` })),
        prompt,
        aspect_ratio: options.aspectRatio || 'match_input_image'
    });

    const headers = signRequest(body, SECRET_QUILLBOT);
    headers['User-Agent'] = 'UnlimAI/1.0';

    const res = await fetch(`${BASE_URL_EDIT}/edit`, { method: 'POST', headers, body });
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Image edit failed: HTTP ${res.status} - ${errText.slice(0, 150)}`);
    }

    const data = await res.json();
    return { success: true, result: data };
}

// ── WhatsApp Media Extraction Helpers ──
function unwrapMsg(m) {
    let cur = m;
    for (let i = 0; i < 6 && cur && typeof cur === 'object'; i++) {
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else break;
    }
    return cur;
}

function findImageMedia(rawMsg) {
    const unwrapped = unwrapMsg(rawMsg);
    if (!unwrapped) return null;

    if (unwrapped.imageMessage) return { type: 'image', media: unwrapped.imageMessage };
    if (unwrapped.documentMessage?.mimetype?.startsWith('image/')) {
        return { type: 'document', media: unwrapped.documentMessage };
    }

    const ctx =
        unwrapped.extendedTextMessage?.contextInfo ||
        unwrapped.imageMessage?.contextInfo ||
        unwrapped.documentMessage?.contextInfo;
    const quoted = unwrapMsg(ctx?.quotedMessage);
    if (!quoted) return null;

    if (quoted.imageMessage) return { type: 'image', media: quoted.imageMessage };
    if (quoted.documentMessage?.mimetype?.startsWith('image/')) {
        return { type: 'document', media: quoted.documentMessage };
    }
    return null;
}

async function downloadImageBuffer(msg) {
    const found = findImageMedia(msg.message);
    if (!found) return null;
    const stream = await downloadContentFromMessage(found.media, found.type);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    if (!buf.length) throw new Error('Failed to download image from WhatsApp.');
    return buf;
}

async function fetchUrlBuffer(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch output asset: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
}

// ── Plugin Export ──
module.exports = {
    command: [
        'flux', 'aigen',
        'aivid', 'img2vid',
        'upscale', 'hd', 'unblur', 'restore', 'enhance', 'denoise',
        'rmbg', 'removebg',
        'aiedit', 'imgedit'
    ],
    description: 'AI Image Gen, Video Gen, Upscaler, Remove BG & Image Editor (PhotoFluxAI)',

    handler: async ({ socket, msg, sender, from, args, prefix, command }) => {
        const chat = sender || from || msg.key.remoteJid;
        let statusMsg = null;
        let lastEditTime = 0;

        const setStatus = async (text, force = false) => {
            const now = Date.now();
            if (!force && statusMsg && now - lastEditTime < 2500) return;
            lastEditTime = now;
            try {
                if (!statusMsg) {
                    statusMsg = await socket.sendMessage(chat, { text }, { quoted: msg });
                } else {
                    await socket.sendMessage(chat, { text, edit: statusMsg.key });
                }
            } catch {}
        };

        try {
            // ── 1. IMAGE GENERATION (.flux / .aigen) ──
            if (command === 'flux' || command === 'aigen') {
                const rawTokens = [...(args || [])];
                let aspectRatio = '1:1';
                let enhanceMode = null;
                const promptTokens = [];

                for (const tok of rawTokens) {
                    const lower = tok.toLowerCase();
                    if (lower.startsWith('--')) {
                        const flag = lower.slice(2);
                        if (ASPECT_RATIOS[flag]) {
                            aspectRatio = ASPECT_RATIOS[flag];
                            continue;
                        }
                        if (['quality', 'fast', 'art', 'artistic', 'anime'].includes(flag)) {
                            enhanceMode = flag;
                            continue;
                        }
                    }
                    promptTokens.push(tok);
                }

                const rawPrompt = promptTokens.join(' ').trim();
                if (!rawPrompt) {
                    return await socket.sendMessage(
                        chat,
                        {
                            text:
                                `━━━[ 🎨 𝙋𝙃𝙊𝙏𝙊𝙁𝙇𝙐𝙓 𝘼𝙄 🎨 ]━━━╮\n\n` +
                                `*Usage:*\n` +
                                `${prefix}flux <prompt> [--ratio] [--style]\n\n` +
                                `*Ratios:* \`--1:1\` \`--16:9\` \`--9:16\` \`--4:3\` \`--3:4\`\n` +
                                `*Styles:* \`--quality\` \`--anime\` \`--art\` \`--fast\`\n\n` +
                                `*Example:*\n` +
                                `${prefix}flux neon samurai in rain --16:9 --anime\n\n` +
                                `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`
                        },
                        { quoted: msg }
                    );
                }

                const finalPrompt = enhanceMode ? enhancePrompt(rawPrompt, enhanceMode) : rawPrompt;
                await socket.sendMessage(chat, { react: { text: '🎨', key: msg.key } });
                await setStatus(`🎨 *Generating AI Image (${aspectRatio})...*\n📊 Progress: 0%`, true);

                const res = await generateImage(finalPrompt, {
                    aspectRatio,
                    onProgress: (p) => {
                        setStatus(`🎨 *Generating AI Image (${aspectRatio})...*\n📊 Progress: ${p}%`);
                    }
                });

                const imgBuf = await fetchUrlBuffer(res.imageUrl);
                await socket.sendMessage(
                    chat,
                    {
                        image: imgBuf,
                        caption:
                            `🎨 *VORTEX MD | AI Image*\n\n` +
                            `📌 *Prompt:* ${rawPrompt}\n` +
                            `📐 *Ratio:* ${aspectRatio}` +
                            (enhanceMode ? `\n✨ *Style:* ${enhanceMode}` : '') +
                            `\n\n> *Powered by VORTEX MD*`
                    },
                    { quoted: msg }
                );

                await setStatus(`✅ *Image generated successfully!*`, true);
                await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
                return;
            }

            // ── 2. VIDEO GENERATION (.aivid / .img2vid) ──
            if (command === 'aivid' || command === 'img2vid') {
                const prompt = (args || []).join(' ').trim();
                const imgBuf = await downloadImageBuffer(msg);

                if (!prompt) {
                    return await socket.sendMessage(
                        chat,
                        {
                            text:
                                `━━━[ 🎬 𝘼𝙄 𝙑𝙄𝘿𝙀𝙊 𝙂𝙀𝙉 🎬 ]━━━╮\n\n` +
                                `*Text-to-Video:*\n` +
                                `${prefix}aivid <prompt>\n\n` +
                                `*Image-to-Video:*\n` +
                                `Reply to an image with \`${prefix}aivid <motion prompt>\`\n\n` +
                                `╰━━━[ 𝕍𝕆ℝ𝕋𝔼𝕏 𝕄𝔻 ]━━━╯`
                        },
                        { quoted: msg }
                    );
                }

                const modeLabel = imgBuf ? 'Image-to-Video' : 'Text-to-Video';
                await socket.sendMessage(chat, { react: { text: '🎬', key: msg.key } });
                await setStatus(`🎬 *Generating ${modeLabel}...*\n⏳ Submitting job...`, true);

                const res = await generateVideo(prompt, {
                    image: imgBuf || undefined,
                    onProgress: (p, st, qPos) => {
                        const qText = qPos > 0 ? `\n🚦 Queue Position: #${qPos}` : '';
                        setStatus(`🎬 *Generating ${modeLabel}...*\n📊 Progress: ${p}% (${st || 'processing'})${qText}`);
                    }
                });

                const vidBuf = await fetchUrlBuffer(res.videoUrl);
                await socket.sendMessage(
                    chat,
                    {
                        video: vidBuf,
                        mimetype: 'video/mp4',
                        caption:
                            `🎬 *VORTEX MD | AI Video (${modeLabel})*\n\n` +
                            `📌 *Prompt:* ${prompt}\n\n` +
                            `> *Powered by VORTEX MD*`
                    },
                    { quoted: msg }
                );

                await setStatus(`✅ *Video generated successfully!*`, true);
                await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
                return;
            }

            // ── 3. IMAGE UPSCALER / ENHANCER (.upscale / .hd / .unblur / .restore / .enhance / .denoise) ──
            if (['upscale', 'hd', 'unblur', 'restore', 'enhance', 'denoise'].includes(command)) {
                const imgBuf = await downloadImageBuffer(msg);
                if (!imgBuf) {
                    return await socket.sendMessage(
                        chat,
                        {
                            text: `❌ *Reply to an image* with \`${prefix}${command}\` (optional scale: \`2\` or \`4\`).`
                        },
                        { quoted: msg }
                    );
                }

                const typeKey = command === 'hd' ? 'upscale' : command;
                const scaleArg = (args[0] || '4').replace(/[^0-9]/g, '');
                const scaleFactor = ['2', '4'].includes(scaleArg) ? scaleArg : '4';

                await socket.sendMessage(chat, { react: { text: '✨', key: msg.key } });
                await setStatus(`✨ *Running AI ${typeKey.toUpperCase()} (${scaleFactor}x)...*\n📊 Progress: 0%`, true);

                const res = await upscaleImage(imgBuf, {
                    type: typeKey,
                    scaleFactor,
                    outputFormat: 'png',
                    onProgress: (p, st) => {
                        setStatus(`✨ *Running AI ${typeKey.toUpperCase()} (${scaleFactor}x)...*\n📊 Progress: ${p}% (${st})`);
                    }
                });

                const outBuf = await fetchUrlBuffer(res.imageUrl);
                await socket.sendMessage(
                    chat,
                    {
                        document: outBuf,
                        mimetype: 'image/png',
                        fileName: `vortex_${typeKey}_${scaleFactor}x.png`,
                        caption:
                            `✨ *VORTEX MD | AI ${typeKey.toUpperCase()}*\n` +
                            `📐 *Scale:* ${scaleFactor}x (Full HD PNG)\n\n` +
                            `> *Powered by VORTEX MD*`
                    },
                    { quoted: msg }
                );

                await setStatus(`✅ *${typeKey.toUpperCase()} completed!*`, true);
                await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
                return;
            }

            // ── 4. REMOVE BACKGROUND (.rmbg / .removebg) ──
            if (command === 'rmbg' || command === 'removebg') {
                const imgBuf = await downloadImageBuffer(msg);
                if (!imgBuf) {
                    return await socket.sendMessage(
                        chat,
                        { text: `❌ *Reply to an image* with \`${prefix}${command}\`.` },
                        { quoted: msg }
                    );
                }

                await socket.sendMessage(chat, { react: { text: '✂️', key: msg.key } });
                await setStatus('✂️ *Removing background (BRIA RMBG 2.0)...*', true);

                const res = await removeBackground(imgBuf);
                const outBuf = await fetchUrlBuffer(res.imageUrl);

                await socket.sendMessage(
                    chat,
                    {
                        document: outBuf,
                        mimetype: 'image/png',
                        fileName: `vortex_rmbg_${Date.now()}.png`,
                        caption: `✂️ *Background Removed (Transparent PNG)*\n\n> *Powered by VORTEX MD*`
                    },
                    { quoted: msg }
                );

                await setStatus('✅ *Background removed!*', true);
                await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
                return;
            }

            // ── 5. AI IMAGE EDITOR (.aiedit / .imgedit) ──
            if (command === 'aiedit' || command === 'imgedit') {
                const prompt = (args || []).join(' ').trim();
                const imgBuf = await downloadImageBuffer(msg);

                if (!imgBuf || !prompt) {
                    return await socket.sendMessage(
                        chat,
                        {
                            text:
                                `❌ *Reply to an image* with an edit prompt.\n` +
                                `*Example:* \`${prefix}aiedit change background to Tokyo at night\``
                        },
                        { quoted: msg }
                    );
                }

                await socket.sendMessage(chat, { react: { text: '🪄', key: msg.key } });
                await setStatus('🪄 *Editing image with AI...*', true);

                const res = await editImage(imgBuf, prompt);
                const data = res.result || {};

                // Extract URL or base64 image from API response
                const outUrl =
                    data.image_url ||
                    data.url ||
                    data.output_url ||
                    data.data?.image_url ||
                    (Array.isArray(data.images) && typeof data.images[0] === 'string' && data.images[0].startsWith('http')
                        ? data.images[0]
                        : null) ||
                    (Array.isArray(data.images) ? data.images[0]?.url : null);

                const outB64 =
                    data.image_base64 ||
                    data.b64_json ||
                    (typeof data.image === 'string' && !data.image.startsWith('http') ? data.image : null) ||
                    (Array.isArray(data.images) && typeof data.images[0] === 'string' && !data.images[0].startsWith('http')
                        ? data.images[0]
                        : null);

                let finalBuf = null;
                if (outUrl) {
                    finalBuf = await fetchUrlBuffer(outUrl);
                } else if (outB64) {
                    finalBuf = bufferFromInput(outB64);
                } else {
                    throw new Error(`Unexpected edit API response: ${JSON.stringify(data).slice(0, 200)}`);
                }

                await socket.sendMessage(
                    chat,
                    {
                        image: finalBuf,
                        caption:
                            `🪄 *VORTEX MD | AI Image Edit*\n\n` +
                            `📌 *Edit Prompt:* ${prompt}\n\n` +
                            `> *Powered by VORTEX MD*`
                    },
                    { quoted: msg }
                );

                await setStatus('✅ *Image edited successfully!*', true);
                await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
            }
        } catch (err) {
            console.error(`[PHOTOFLUX ${command.toUpperCase()} ERROR]`, err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
            await setStatus(`❌ *Failed:* ${err.message}`, true);
        }
    }
};
