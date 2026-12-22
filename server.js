// language: Node.js, file: server.js
// AS Multiverse / pww lecture downloader backend
// Resolves signed stream URLs and proxies downloads

const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3847;

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- helpers ----------

function parseLectureUrl(raw) {
  try {
    const u = new URL(raw);
    const p = u.searchParams;
    return {
      batchId: p.get('batchId') || '',
      subjectId: p.get('SubjectId') || p.get('subjectId') || '',
      childId: p.get('ChildId') || p.get('childId') || p.get('altLectureId') || '',
      type: p.get('Type') || p.get('type') || 'penpencilvdo',
      title: p.get('title') || 'lecture',
      altLectureId: p.get('altLectureId') || p.get('ChildId') || ''
    };
  } catch (e) {
    return null;
  }
}

function cleanFilename(title) {
  return (title || 'lecture')
    .replace(/\+/g, ' ')
    .replace(/%7C/g, '|')
    .replace(/%3A/g, ':')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180) + '.mp4';
}

// ---------- resolve signed stream ----------

async function resolveStream({ batchId, subjectId, childId, tokens }) {
  const ts = Date.now();
  const playUrl = `https://peedablu.com/play.php?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&childId=${encodeURIComponent(childId)}&_t=${ts}`;

  // Primary: call play.php with proper Referer + tokens
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Referer': 'https://player.studybeepro.in/',
    'Origin': 'https://player.studybeepro.in',
    'Accept': 'application/json, text/plain, */*',
  };

  if (tokens?.accessToken) {
    headers['Authorization'] = `Bearer ${tokens.accessToken}`;
  }
  if (tokens?.pwAccessToken) {
    headers['x-access-token'] = tokens.pwAccessToken;
    headers['pw-access-token'] = tokens.pwAccessToken;
  }
  if (tokens?.refreshToken) {
    headers['x-refresh-token'] = tokens.refreshToken;
  }

  // Also try with cookies string if provided
  if (tokens?.cookieHeader) {
    headers['Cookie'] = tokens.cookieHeader;
  }

  let playRes;
  try {
    playRes = await fetch(playUrl, { headers, redirect: 'follow', timeout: 15000 });
  } catch (err) {
    throw new Error(`play.php request failed: ${err.message}`);
  }

  const playText = await playRes.text();
  let playJson;
  try {
    playJson = JSON.parse(playText);
  } catch {
    // sometimes it returns the URL directly or HTML
    if (playText.includes('streamvideo.co.in')) {
      const m = playText.match(/https:\/\/streamvideo\.co\.in\/stream\/[^\s"'<>]+/);
      if (m) return { url: m[0], raw: playText };
    }
    throw new Error(`play.php returned non-JSON (${playRes.status}): ${playText.slice(0, 300)}`);
  }

  // Common response shapes
  if (playJson.success === false) {
    throw new Error(playJson.message || 'play.php rejected request');
  }

  const streamUrl =
    playJson.url ||
    playJson.streamUrl ||
    playJson.videoUrl ||
    playJson.data?.url ||
    playJson.data?.streamUrl ||
    playJson.data?.videoUrl ||
    (typeof playJson.data === 'string' && playJson.data.includes('streamvideo') ? playJson.data : null);

  if (!streamUrl) {
    // last resort: deep search
    const str = JSON.stringify(playJson);
    const m = str.match(/https:\/\/streamvideo\.co\.in\/stream\/[^"\\]+/);
    if (m) return { url: m[0].replace(/\\u0026/g, '&'), raw: playJson };
    throw new Error('Could not find stream URL in play.php response: ' + JSON.stringify(playJson).slice(0, 400));
  }

  return { url: streamUrl, raw: playJson };
}

// ---------- API routes ----------

app.post('/api/resolve', async (req, res) => {
  try {
    const { lectureUrl, tokens } = req.body;
    if (!lectureUrl) return res.status(400).json({ error: 'lectureUrl required' });

    const parsed = parseLectureUrl(lectureUrl);
    if (!parsed || !parsed.batchId || !parsed.childId) {
      return res.status(400).json({ error: 'Invalid lecture URL – missing batchId or ChildId' });
    }

    const result = await resolveStream({
      batchId: parsed.batchId,
      subjectId: parsed.subjectId,
      childId: parsed.childId,
      tokens: tokens || {}
    });

    res.json({
      ok: true,
      title: decodeURIComponent(parsed.title.replace(/\+/g, ' ')),
      filename: cleanFilename(parsed.title),
      streamUrl: result.url,
      meta: {
        batchId: parsed.batchId,
        subjectId: parsed.subjectId,
        childId: parsed.childId
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Proxy download – streams the file with correct headers so browser can save it
app.get('/api/download', async (req, res) => {
  try {
    const streamUrl = req.query.url;
    const filename = req.query.filename || 'lecture.mp4';

    if (!streamUrl || !streamUrl.startsWith('https://streamvideo.co.in/')) {
      return res.status(400).json({ error: 'Invalid or missing stream URL' });
    }

    const upstream = await fetch(streamUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Referer': 'https://player.studybeepro.in/',
        'Origin': 'https://player.studybeepro.in',
        'Accept': '*/*',
        'Range': req.headers.range || ''
      },
      timeout: 0
    });

    if (!upstream.ok && upstream.status !== 206) {
      return res.status(upstream.status).json({
        error: `Upstream returned ${upstream.status}`,
        body: await upstream.text().then(t => t.slice(0, 300))
      });
    }

    // Forward status & important headers
    res.status(upstream.status);
    const contentType = upstream.headers.get('content-type') || 'video/mp4';
    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    const acceptRanges = upstream.headers.get('accept-ranges');

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/"/g, '')}"`);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (contentRange) res.setHeader('Content-Range', contentRange);
    if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
    res.setHeader('Cache-Control', 'no-store');

    upstream.body.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    } else {
      res.end();
    }
  }
});

// Health
app.get('/api/health', (_, res) => res.json({ ok: true, ts: Date.now() }));

app.listen(PORT, () => {
  console.log(`Lecture downloader running → http://localhost:${PORT}`);
});
