import sdkLicense from '../node_modules/@evenrealities/even_hub_sdk/LICENSE?raw';

// Only the SDK is bundled at runtime; its package has no runtime dependencies.
// Load the exact notice from the installed, locked version rather than retyping it.
function pages(text: string): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      if (line && line.length + word.length + 1 > 44) { lines.push(line); line = ''; }
      line += `${line ? ' ' : ''}${word}`;
    }
    lines.push(line);
  }
  return Array.from({ length: Math.ceil(lines.length / 7) }, (_, index) => lines.slice(index * 7, index * 7 + 7).join('\n'));
}

export const CREDIT_PAGES = [
  'Map data: © OpenStreetMap contributors\nOpen Database License (ODbL)\nwww.openstreetmap.org/copyright\n\nFull links and notices are also available\non the companion screen.',
  ...pages(`Even Hub SDK 0.0.16\n${sdkLicense}`),
];
export const SDK_LICENSE = sdkLicense;
