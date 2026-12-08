const fs = require('fs');
const path = require('path');

const candidatePaths = [
    path.join(__dirname, 'node_modules', '@dnuzi', 'baileys', 'lib', 'Utils', 'validate-connection.js'),
    path.join(__dirname, 'node_modules', 'baileys', 'lib', 'Utils', 'validate-connection.js')
];

for (const filePath of candidatePaths) {
    if (!fs.existsSync(filePath)) continue;

    let code = fs.readFileSync(filePath, 'utf8');
    const protoRef = code.includes('WAProto_1.proto') ? 'WAProto_1.proto' : 'proto';

    let updated = code;

    // 1. DeviceProps.PlatformType -> ANDROID_TABLET
    updated = updated.replace(
        /const getPlatformType\s*=\s*\([^)]*\)\s*=>\s*\{[\s\S]*?\};/,
        `/* VORTEX_VV_PATCH */\nconst getPlatformType = () => ${protoRef}.DeviceProps.PlatformType.ANDROID_TABLET;`
    );
    updated = updated.replace(/os\s*:\s*browser\[0\]/g, `os: 'Android'`);

    // 2. UserAgent.Platform.WEB -> ANDROID (View Once delivery සඳහා අත්‍යවශ්‍යයි)
    updated = updated.replace(
        new RegExp(`${protoRef.replace('.', '\\.')}\\.ClientPayload\\.UserAgent\\.Platform\\.WEB`, 'g'),
        `${protoRef}.ClientPayload.UserAgent.Platform.ANDROID`
    );

    if (updated !== code) {
        fs.writeFileSync(filePath, updated, 'utf8');
        console.log(`✅ [Patch] Patched Android companion + UserAgent: ${filePath}`);
    } else {
        console.log(`⚠️ [Patch] No changes applied to: ${filePath}`);
    }
}
