// Extract the import lines around a marker inside app.asar (plain concatenation, not compressed).
const fs = require('fs');
const path = 'E:\\DeepSeek harness\\DSH desk\\resources\\app.asar';
const marker = 'export const Config: Schema<AcpConfig>';
const buf = fs.readFileSync(path, 'latin1');
const idx = buf.indexOf(marker);
if (idx < 0) { console.log('marker not found'); process.exit(0); }
const start = Math.max(0, idx - 3000);
const text = Buffer.from(buf.slice(start, idx), 'latin1').toString('utf8');
const lines = text.split(/\r?\n/).filter((l) => /^import\s/.test(l) || /\bfrom\s+['"]/.test(l));
console.log(lines.join('\n'));
