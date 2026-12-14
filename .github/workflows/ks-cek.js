const s = require('fs').readFileSync('desktop/main.js', 'utf8').replace(/\r/g, '');
const a = s.indexOf("const src = `Add-Type -TypeDefinition @\"\nusing System; using System.Runtime.InteropServices; using System.Threading;\npublic static class KankaKs");
const b = s.indexOf("[KankaKs]::Run('${arg}')`;", a);
if (a < 0 || b < 0) process.exit(3);
require('fs').writeFileSync('ks.ps1', s.slice(a + 13, b) + "[KankaKs]::Run('77:0,1,0,0;5:0,0,0,0;68:1,1,0,0')\n");
