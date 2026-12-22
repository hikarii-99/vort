const { exec } = require('child_process');
const path = require('path');

// vort/plugins/update.js -> vort/ folder එක auto ගන්නවා
const BOT_DIR = path.resolve(__dirname, '..');

function runCmd(cmd, timeout = 60_000) {
    return new Promise((resolve, reject) => {
        exec(cmd, { cwd: BOT_DIR, timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
                return reject(new Error((stderr || stdout || err.message).trim()));
            }
            resolve((stdout || stderr || 'Done (no output)').trim());
        });
    });
}

function triggerPm2Restart() {
    setTimeout(() => {
        if (process.env.pm_id !== undefined) {
            exec(`pm2 restart ${process.env.pm_id}`, () => process.exit(0));
        } else {
            process.exit(0);
        }
    }, 1500);
}

module.exports = {
    command: ['update', 'gitpull', 'pull', 'restart', 'reboot'],
    description: 'Git Pull and PM2 Restart from WhatsApp (Owner Only)',
    ownerOnly: true,

    handler: async ({ socket, msg, sender, from, args, command }) => {
        const chat = sender || from || msg.key.remoteJid;

        try {
            // ── 1. PM2 RESTART ONLY (.restart / .reboot) ──
            if (command === 'restart' || command === 'reboot') {
                await socket.sendMessage(chat, { react: { text: '🔄', key: msg.key } });
                await socket.sendMessage(
                    chat,
                    { text: '🔄 *Restarting VORTEX MD via PM2...*\n_Back online in a few seconds._' },
                    { quoted: msg }
                );
                triggerPm2Restart();
                return;
            }

            // ── 2. GIT PULL ONLY (.pull / .gitpull) ──
            if (command === 'pull' || command === 'gitpull') {
                await socket.sendMessage(chat, { react: { text: '⏳', key: msg.key } });
                const out = await runCmd('git pull');
                const trimmed = out.length > 3000 ? out.slice(0, 3000) + '\n... (truncated)' : out;

                await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
                return await socket.sendMessage(
                    chat,
                    { text: `📥 *Git Pull Result:*\n\`\`\`\n${trimmed}\n\`\`\`\n\n> *VORTEX MD*` },
                    { quoted: msg }
                );
            }

            // ── 3. FULL UPDATE: GIT PULL + AUTO PM2 RESTART (.update) ──
            await socket.sendMessage(chat, { react: { text: '⏳', key: msg.key } });
            const pullOut = await runCmd('git pull');
            const isUpToDate = /already up to date/i.test(pullOut);
            const forceRestart = (args[0] || '').toLowerCase() === 'force';

            if (isUpToDate && !forceRestart) {
                await socket.sendMessage(chat, { react: { text: '✅', key: msg.key } });
                return await socket.sendMessage(
                    chat,
                    { text: '✅ *Already up to date!* No restart needed.\n_Use `.update force` to restart anyway._' },
                    { quoted: msg }
                );
            }

            // package.json වෙනස් වෙලා නම් auto npm install ගහනවා
            let npmNote = '';
            if (/package\.json/i.test(pullOut)) {
                await socket.sendMessage(
                    chat,
                    { text: '📦 *package.json changed!* Running `npm install`...' },
                    { quoted: msg }
                );
                await runCmd('npm install', 180_000);
                npmNote = '\n📦 `npm install` completed.';
            }

            const trimmed = pullOut.length > 2500 ? pullOut.slice(0, 2500) + '\n... (truncated)' : pullOut;

            await socket.sendMessage(chat, { react: { text: '🔄', key: msg.key } });
            await socket.sendMessage(
                chat,
                {
                    text: `✅ *Update Pulled!*\n\`\`\`\n${trimmed}\n\`\`\`${npmNote}\n\n🔄 *Restarting PM2 now...*`
                },
                { quoted: msg }
            );

            triggerPm2Restart();
        } catch (err) {
            console.error('[UPDATE ERROR]', err.message);
            await socket.sendMessage(chat, { react: { text: '❌', key: msg.key } });
            await socket.sendMessage(
                chat,
                { text: `❌ *Command Failed:*\n\`\`\`\n${err.message.slice(0, 1500)}\n\`\`\`` },
                { quoted: msg }
            );
        }
    }
};
