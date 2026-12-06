const fs = require('fs');
const path = require('path');

const candidatePaths = [
    path.join(__dirname, 'node_modules', '@dnuzi', 'baileys', 'lib', 'Utils', 'validate-connection.js'),
    path.join(__dirname, 'node_modules', 'baileys', 'lib', 'Utils', 'validate-connection.js')
];

let patchedAny = false;

for (const filePath of candidatePaths) {
    if (!fs.existsSync(filePath)) continue;

    let code = fs.readFileSync(filePath, 'utf8');

    if (code.includes('/* VORTEX_VV_PATCH */')) {
        console.log(`✅ [Patch] Already patched: ${filePath}`);
        patchedAny = true;
        continue;
    }

    // CJS (WAProto_1.proto) ද ESM (proto) ද කියලා auto-detect කරනවා
    const protoRef = code.includes('WAProto_1.proto') ? 'WAProto_1.proto' : 'proto';
    const targetPlatform = `${protoRef}.DeviceProps.PlatformType.ANDROID_TABLET`;

    let updated = code;

    // 1. const getPlatformType = (...) => { ... };
    const arrowFnRegex = /const getPlatformType\s*=\s*\([^)]*\)\s*=>\s*\{[\s\S]*?\};/;
    if (arrowFnRegex.test(updated)) {
        updated = updated.replace(
            arrowFnRegex,
            `/* VORTEX_VV_PATCH */\nconst getPlatformType = () => ${targetPlatform};`
        );
    }

    // 2. function getPlatformType(...) { ... }
    if (updated === code) {
        const stdFnRegex = /function getPlatformType\s*\([^)]*\)\s*\{[\s\S]*?\}/;
        if (stdFnRegex.test(updated)) {
            updated = updated.replace(
                stdFnRegex,
                `/* VORTEX_VV_PATCH */\nfunction getPlatformType() { return ${targetPlatform}; }`
            );
        }
    }

    // 3. Fallback: inline platformType: ...
    if (updated === code) {
        const inlineRegex = /platformType\s*:\s*[^,\n}]+/;
        if (inlineRegex.test(updated)) {
            updated = updated.replace(
                inlineRegex,
                `/* VORTEX_VV_PATCH */ platformType: ${targetPlatform}`
            );
        }
    }

    // deviceProps os එක Android විදිහට සෙට් කරනවා
    updated = updated.replace(/os\s*:\s*browser\[0\]/g, `os: 'Android'`);

    if (updated !== code) {
        fs.writeFileSync(filePath, updated, 'utf8');
        console.log(`✅ [Patch] Patched @dnuzi/baileys (${protoRef}): ${filePath}`);
        patchedAny = true;
    } else {
        console.log(`⚠️ [Patch] Pattern not found in: ${filePath}`);
    }
}

if (!patchedAny) {
    console.log('⚠️ [Patch] @dnuzi/baileys validate-connection.js not found.');
}
