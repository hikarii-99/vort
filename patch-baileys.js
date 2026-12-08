const fs = require('fs');
const path = require('path');

const candidatePaths = [
    path.join(__dirname, 'node_modules', '@dnuzi', 'baileys', 'lib', 'Utils', 'validate-connection.js'),
    path.join(__dirname, 'node_modules', 'baileys', 'lib', 'Utils', 'validate-connection.js')
];

let reverted = false;

for (const filePath of candidatePaths) {
    if (!fs.existsSync(filePath)) continue;

    let code = fs.readFileSync(filePath, 'utf8');
    const protoRef = code.includes('WAProto_1.proto') ? 'WAProto_1.proto' : 'proto';

    // කලින් cached build එකක ANDROID UserAgent patch එක වැදිලා තිබුණොත් ආයේ WEB වලට හරවනවා
    const androidUaRegex = new RegExp(
        `${protoRef.replace('.', '\\.')}\\.ClientPayload\\.UserAgent\\.Platform\\.ANDROID`,
        'g'
    );

    if (androidUaRegex.test(code)) {
        code = code.replace(
            androidUaRegex,
            `${protoRef}.ClientPayload.UserAgent.Platform.WEB`
        );
        fs.writeFileSync(filePath, code, 'utf8');
        console.log(`🔄 [Patch] Reverted UserAgent back to WEB for Pairing Code: ${filePath}`);
        reverted = true;
    }
}

if (!reverted) {
    console.log('✅ [Patch] Baileys UserAgent is clean (Pairing Code ready).');
}
