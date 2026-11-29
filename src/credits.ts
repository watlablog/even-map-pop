import sdkLicense from '../node_modules/@evenrealities/even_hub_sdk/LICENSE?raw';
import transformersLicense from '../node_modules/@huggingface/transformers/LICENSE?raw';
import jinjaLicense from '../node_modules/@huggingface/jinja/LICENSE?raw';
import tokenizerLicense from '../node_modules/@huggingface/tokenizers/LICENSE?raw';
import ortLicense from './assets/onnxruntime-LICENSE.txt?raw';
import whisperLicense from './assets/whisper-LICENSE.txt?raw';
import vectorTileLicense from '../node_modules/@mapbox/vector-tile/LICENSE.txt?raw';
import pbfLicense from '../node_modules/pbf/LICENSE?raw';
import pointLicense from '../node_modules/@mapbox/point-geometry/LICENSE?raw';

// Installed JS package notices and upstream notices for the runtime/model.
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
  'Place search: Photon by komoot\nApache-2.0 (service software)\nOSM search data: ODbL\nphoton.komoot.io\n\nVoice: Whisper (OpenAI)\nMIT; ONNX conversion: Apache-2.0',
  'Local recognition runtime:\nTransformers.js 4.3.2: Apache-2.0\nHugging Face Jinja: MIT\nHugging Face Tokenizers: Apache-2.0\nONNX Runtime Web: MIT\nFull notices and upstream links are\navailable on the companion screen.',
  'Road geometry: OSM Shortbread vector tiles\n@mapbox/vector-tile 3.0.0: BSD-3-Clause\npbf 5.2.1: BSD-3-Clause\n@mapbox/point-geometry: ISC\nFull notices are on the companion screen.',
  'Japanese text conversion:\nGoogle Japanese Input CGI API\nwww.google.co.jp/intl/jp/ime/cgiapi.html\nSearch words only; no audio or GPS.',
  ...pages(`Even Hub SDK 0.0.16\n${sdkLicense}`),
];
export const SDK_LICENSE = sdkLicense;
export const LEGAL_NOTICES = [
  '@mapbox/vector-tile 3.0.0\nhttps://github.com/mapbox/vector-tile-js\n' + vectorTileLicense,
  'pbf 5.2.1\nhttps://github.com/mapbox/pbf\n' + pbfLicense,
  '@mapbox/point-geometry\n' + pointLicense,
  'Transformers.js 4.3.2\nhttps://github.com/huggingface/transformers.js\n' + transformersLicense,
  'Hugging Face Jinja\n' + jinjaLicense,
  'Hugging Face Tokenizers\n' + tokenizerLicense,
  'ONNX Runtime Web\nhttps://github.com/microsoft/onnxruntime\n' + ortLicense,
  'Whisper original model\nhttps://github.com/openai/whisper\n' + whisperLicense,
  'ONNX conversion: onnx-community/whisper-small, whisper-base and whisper-tiny\nApache-2.0 (license text above)\nhttps://huggingface.co/onnx-community/whisper-base',
].join('\n\n────────────────\n\n');
