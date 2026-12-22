// language: Node.js (zero dependencies)
// AS Multiverse lecture downloader – pure Node stdlib
// Usage: node server-zero.js

const http = require('http');
const https = require('https');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');

const PORT = 3847; // fixed – ignore env PORT to avoid conflicts
const PUBLIC = path.join(__dirname, 'public');

// ---------- tiny helpers ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function fetchUrl(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(urlStr, {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      timeout: opts.timeout || 20000
    }, (res) => {
      // follow one redirect
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchUrl(res.headers.location, opts).then(resolve, reject);
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
          text: () => Buffer.concat(chunks).toString('utf8')
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function streamUrl(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(urlStr, {
      method: 'GET',
      headers: opts.headers || {}
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return streamUrl(res.headers.location, opts).then(resolve, reject);
      }
      resolve(res);
    });
    req.on('error', reject);
    req.end();
  });
}

// ---------- lecture logic ----------

function parseLectureUrl(raw) {
  try {
    const u = new URL(raw);
    const p = u.searchParams;
    return {
      batchId: p.get('batchId') || '',
      subjectId: p.get('SubjectId') || p.get('subjectId') || '',
      childId: p.get('ChildId') || p.get('childId') || p.get('altLectureId') || '',
      title: p.get('title') || 'lecture',
      altLectureId: p.get('altLectureId') || p.get('ChildId') || ''
    };
  } catch {
    return null;
  }
}

function cleanFilename(title) {
  return (title || 'lecture')
    .replace(/\+/g, ' ')
    .replace(/%7C/gi, '|')
    .replace(/%3A/gi, ':')
    .replace(/%20/g, ' ')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180) + '.mp4';
}

async function resolveStream({ batchId, subjectId, childId, tokens }) {
  const ts = Date.now();
  const playUrl = `https://peedablu.com/play.php?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&childId=${encodeURIComponent(childId)}&_t=${ts}`;

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Referer': 'https://player.studybeepro.in/',
    'Origin': 'https://player.studybeepro.in',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9'
  };

  if (tokens.accessToken) headers['Authorization'] = `Bearer ${tokens.accessToken}`;
  if (tokens.pwAccessToken) {
    headers['x-access-token'] = tokens.pwAccessToken;
    headers['pw-access-token'] = tokens.pwAccessToken;
  }
  if (tokens.refreshToken) headers['x-refresh-token'] = tokens.refreshToken;
  if (tokens.cookieHeader) headers['Cookie'] = tokens.cookieHeader;

  const res = await fetchUrl(playUrl, { headers });
  const text = res.text();

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const m = text.match(/https:\/\/streamvideo\.co\.in\/stream\/[^\s"'<>\\]+/);
    if (m) return { url: m[0].replace(/\\u0026/g, '&') };
    throw new Error(`play.php non-JSON (${res.status}): ${text.slice(0, 250)}`);
  }

  if (json.success === false) {
    throw new Error(json.message || 'play.php rejected the request');
  }

  let streamUrl =
    json.url || json.streamUrl || json.videoUrl ||
    (json.data && (json.data.url || json.data.streamUrl || json.data.videoUrl)) ||
    (typeof json.data === 'string' && json.data.includes('streamvideo') ? json.data : null);

  if (!streamUrl) {
    const m = JSON.stringify(json).match(/https:\/\/streamvideo\.co\.in\/stream\/[^"\\]+/);
    if (m) streamUrl = m[0].replace(/\\u0026/g, '&');
  }

  if (!streamUrl) {
    throw new Error('No stream URL found in response: ' + JSON.stringify(json).slice(0, 350));
  }
  return { url: streamUrl };
}

// ---------- server ----------

const server = http.createServer(async (req, res) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  const u = new URL(req.url, `http://localhost:${PORT}`);

  // static
  if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
    const html = fs.readFileSync(path.join(PUBLIC, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  // health
  if (u.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, ts: Date.now() });
  }

  // resolve
  if (req.method === 'POST' && u.pathname === '/api/resolve') {
    try {
      const body = JSON.parse(await readBody(req));
      const parsed = parseLectureUrl(body.lectureUrl || '');
      if (!parsed || !parsed.batchId || !parsed.childId) {
        return sendJson(res, 400, { error: 'Invalid lecture URL – need batchId and ChildId' });
      }

      const result = await resolveStream({
        batchId: parsed.batchId,
        subjectId: parsed.subjectId,
        childId: parsed.childId,
        tokens: body.tokens || {}
      });

      return sendJson(res, 200, {
        ok: true,
        title: decodeURIComponent((parsed.title || '').replace(/\+/g, ' ')),
        filename: cleanFilename(parsed.title),
        streamUrl: result.url,
        meta: {
          batchId: parsed.batchId,
          subjectId: parsed.subjectId,
          childId: parsed.childId
        }
      });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  // download proxy
  if (req.method === 'GET' && u.pathname === '/api/download') {
    try {
      const streamUrl = u.searchParams.get('url') || '';
      const filename = u.searchParams.get('filename') || 'lecture.mp4';

      if (!streamUrl.startsWith('https://streamvideo.co.in/')) {
        return sendJson(res, 400, { error: 'Invalid stream URL' });
      }

      const upstream = await streamUrl(streamUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Referer': 'https://player.studybeepro.in/',
          'Origin': 'https://player.studybeepro.in',
          'Accept': '*/*',
          'Range': req.headers.range || ''
        }
      });

      if (upstream.statusCode >= 400) {
        return sendJson(res, upstream.statusCode, { error: `Upstream ${upstream.statusCode}` });
      }

      const headers = {
        'Content-Type': upstream.headers['content-type'] || 'video/mp4',
        'Content-Disposition': `attachment; filename="${filename.replace(/"/g, '')}"`,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      };
      if (upstream.headers['content-length']) headers['Content-Length'] = upstream.headers['content-length'];
      if (upstream.headers['content-range']) headers['Content-Range'] = upstream.headers['content-range'];
      if (upstream.headers['accept-ranges']) headers['Accept-Ranges'] = upstream.headers['accept-ranges'];

      res.writeHead(upstream.statusCode, headers);
      upstream.pipe(res);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
      else res.end();
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`\n  Lecture Downloader ready`);
  console.log(`  → http://localhost:${PORT}\n`);
});
