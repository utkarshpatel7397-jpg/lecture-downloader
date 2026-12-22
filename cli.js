#!/usr/bin/env node
// language: Node.js (zero dep) – one-shot lecture downloader
// Usage:
//   node cli.js "<lecture-url>" --token "eyJ..." [--out lecture.mp4]
//   node cli.js "<lecture-url>" --cookies cookies.json

const https = require('https');
const http = require('http');
const fs = require('fs');
const { URL } = require('url');
const path = require('path');

function fetch(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(urlStr, {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      timeout: 25000
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetch(res.headers.location, opts).then(resolve, reject);
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

function parseArgs() {
  const args = process.argv.slice(2);
  const out = { url: null, token: null, cookies: null, outfile: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--token') out.token = args[++i];
    else if (args[i] === '--cookies') out.cookies = args[++i];
    else if (args[i] === '--out' || args[i] === '-o') out.outfile = args[++i];
    else if (!args[i].startsWith('-')) out.url = args[i];
  }
  return out;
}

function parseLecture(raw) {
  const u = new URL(raw);
  const p = u.searchParams;
  return {
    batchId: p.get('batchId'),
    subjectId: p.get('SubjectId') || p.get('subjectId'),
    childId: p.get('ChildId') || p.get('childId') || p.get('altLectureId'),
    title: decodeURIComponent((p.get('title') || 'lecture').replace(/\+/g, ' '))
  };
}

function cleanName(t) {
  return t.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 160) + '.mp4';
}

async function main() {
  const args = parseArgs();
  if (!args.url) {
    console.error('Usage: node cli.js "<lecture-url>" [--token JWT] [--cookies file.json] [-o out.mp4]');
    process.exit(1);
  }

  const parsed = parseLecture(args.url);
  if (!parsed.batchId || !parsed.childId) {
    console.error('URL missing batchId or ChildId');
    process.exit(1);
  }

  let tokens = {};
  if (args.token) tokens.accessToken = args.token;
  if (args.cookies) {
    const arr = JSON.parse(fs.readFileSync(args.cookies, 'utf8'));
    const map = {};
    arr.forEach(c => map[c.name] = c.value);
    tokens = {
      accessToken: map.accessToken,
      pwAccessToken: map.pwAccessToken,
      refreshToken: map.refreshToken,
      cookieHeader: arr.map(c => `${c.name}=${c.value}`).join('; ')
    };
  }

  console.log('Resolving stream…');
  const ts = Date.now();
  const playUrl = `https://peedablu.com/play.php?batchId=${parsed.batchId}&subjectId=${parsed.subjectId}&childId=${parsed.childId}&_t=${ts}`;

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Referer': 'https://player.studybeepro.in/',
    'Origin': 'https://player.studybeepro.in',
    'Accept': 'application/json, text/plain, */*'
  };
  if (tokens.accessToken) headers['Authorization'] = `Bearer ${tokens.accessToken}`;
  if (tokens.pwAccessToken) headers['x-access-token'] = tokens.pwAccessToken;
  if (tokens.cookieHeader) headers['Cookie'] = tokens.cookieHeader;

  const playRes = await fetch(playUrl, { headers });
  const text = playRes.body.toString('utf8');
  let streamUrl;

  try {
    const j = JSON.parse(text);
    streamUrl = j.url || j.streamUrl || j.videoUrl ||
      (j.data && (j.data.url || j.data.streamUrl)) ||
      (typeof j.data === 'string' ? j.data : null);
    if (!streamUrl) {
      const m = JSON.stringify(j).match(/https:\/\/streamvideo\.co\.in\/stream\/[^"\\]+/);
      if (m) streamUrl = m[0].replace(/\\u0026/g, '&');
    }
  } catch {
    const m = text.match(/https:\/\/streamvideo\.co\.in\/stream\/[^\s"'<>]+/);
    if (m) streamUrl = m[0];
  }

  if (!streamUrl) {
    console.error('Could not extract stream URL. Response:', text.slice(0, 400));
    process.exit(1);
  }

  console.log('Stream:', streamUrl.slice(0, 80) + '…');
  const outfile = args.outfile || cleanName(parsed.title);
  console.log('Downloading →', outfile);

  const file = fs.createWriteStream(outfile);
  const u = new URL(streamUrl);
  const lib = u.protocol === 'https:' ? https : http;

  await new Promise((resolve, reject) => {
    const req = lib.get(streamUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0',
        'Referer': 'https://player.studybeepro.in/',
        'Origin': 'https://player.studybeepro.in'
      }
    }, res => {
      if (res.statusCode >= 400) {
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const total = +res.headers['content-length'] || 0;
      let received = 0;
      const t0 = Date.now();

      res.on('data', chunk => {
        received += chunk.length;
        file.write(chunk);
        if (total) {
          const pct = ((received / total) * 100).toFixed(1);
          const speed = ((received / 1048576) / ((Date.now() - t0) / 1000)).toFixed(1);
          process.stdout.write(`\r  ${pct}%  ${(received / 1048576).toFixed(1)} MB  ${speed} MB/s   `);
        }
      });
      res.on('end', () => {
        file.end();
        console.log('\nDone.');
        resolve();
      });
    });
    req.on('error', reject);
  });
}

main().catch(e => {
  console.error(e.message);
  process.exit(1);
});
