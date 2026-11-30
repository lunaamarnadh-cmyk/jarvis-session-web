const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
  delay
} = require('@whiskeysockets/baileys');

const app = express();
app.use(express.json());

const AUTH_DIR = path.join(os.tmpdir(), 'jarvis_auth_session');
let latestQr = null;
let latestSessionId = null;
let latestPairingCode = '';
let latestStatus = 'Ready';
let sock = null;

function resetAuthFolder() {
  try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch {}
}

function buildJarvisSessionId() {
  const credsPath = path.join(AUTH_DIR, 'creds.json');
  if (!fs.existsSync(credsPath)) return null;
  const rawCreds = fs.readFileSync(credsPath, 'utf8');
  return 'Jarvis;' + Buffer.from(rawCreds).toString('base64');
}

async function createSocket(phoneNumber = '', retries = 1, keepAuth = false) {
  if (sock) {
    try { sock.ev.removeAllListeners(); sock.end(undefined); } catch {}
    sock = null;
  }
  if (!keepAuth) {
    resetAuthFolder();
  }
  latestQr = null;
  latestSessionId = null;
  if (!keepAuth) latestPairingCode = '';
  latestStatus = 'Connecting to WhatsApp...';

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  return new Promise((resolve, reject) => {
    let pairRequested = false;
    let settled = false;

    sock = makeWASocket({
      version,
      logger: pino({ level: 'silent' }),
      auth: state,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { qr, connection, lastDisconnect } = update;
      const statusCode = Number(lastDisconnect?.error?.output?.statusCode || 0);
      const errMsg = lastDisconnect?.error?.message || '';
      console.log('CONN UPDATE:', JSON.stringify({ connection, hasQr: Boolean(qr), statusCode, errMsg }));

      if (qr && !phoneNumber) {
        latestQr = await QRCode.toDataURL(qr);
        latestStatus = 'Scan QR Code';
        if (!settled) { settled = true; resolve({ ok: true }); }
      }

      if (phoneNumber && !pairRequested && (connection === 'connecting' || qr)) {
        pairRequested = true;
        try {
          let cleanNum = phoneNumber.replace(/[^0-9]/g, '');
          if (cleanNum.length === 10) cleanNum = '91' + cleanNum;
          await delay(2500);
          const rawCode = await sock.requestPairingCode(cleanNum);
          const formattedCode = rawCode ? rawCode.match(/.{1,4}/g).join('-') : '';
          latestPairingCode = formattedCode;
          latestStatus = 'Pairing Code Ready';
          if (!settled) { settled = true; resolve({ code: formattedCode }); }
        } catch (err) {
          console.error('PAIR ERROR:', err);
          latestStatus = 'Error: ' + err.message;
          if (!settled) { settled = true; reject(err); }
        }
      }

      if (connection === 'open') {
        await delay(2000);
        latestSessionId = buildJarvisSessionId();
        latestQr = null;
        latestStatus = latestSessionId ? 'Connected! Session ID ready' : 'Connected, building Session ID...';
      } else if (connection === 'close') {
        if (statusCode === 401) {
          resetAuthFolder();
        }
        if (statusCode === 428 && retries > 0 && !latestSessionId) {
          if (!settled) { settled = true; }
          latestStatus = 'Connection Terminated (428) — Retrying...';
          await delay(2000);
          createSocket(phoneNumber, retries - 1, true).then(resolve).catch(reject);
          return;
        }
        if (!latestSessionId) {
          latestStatus = `Error: ${errMsg || 'Connection Closed'} (${statusCode})`;
        }
        if (!settled) {
          settled = true;
          reject(new Error(`${errMsg || 'Connection Closed'} (${statusCode})`));
        }
      }
    });

    setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Timeout waiting for WhatsApp response'));
      }
    }, 30000);
  });
}

function renderPage(req, res) {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Jarvis Session Generator</title>
      <style>
        body { font-family: sans-serif; background: #0f172a; color: #f8fafc; padding: 20px; max-width: 520px; margin: auto; }
        input, button { padding: 12px; margin: 8px 0; width: 100%; border-radius: 8px; border: none; font-size: 15px; box-sizing: border-box; }
        button { background: #22c55e; color: #052e16; font-weight: bold; cursor: pointer; }
        .copy-btn { background: #38bdf8; color: #082f49; }
        input, textarea { background: #fff; color: #0f172a; }
        textarea { width: 100%; height: 150px; border-radius: 8px; padding: 10px; background: #1e293b; color: #e2e8f0; word-break: break-all; box-sizing: border-box; }
        img { max-width: 260px; display: block; margin: 12px auto; background: #fff; padding: 8px; border-radius: 8px; }
        #status { margin: 10px 0; font-weight: bold; color: #38bdf8; }
      </style>
    </head>
    <body>
      <h2>Jarvis Session ID Generator</h2>
      <button onclick="startQr()">Generate QR Code</button>
      <input id="phone" value="918086165391" placeholder="91XXXXXXXXXX" />
      <button onclick="requestPair()">Get Pairing Code</button>
      <div id="status">Ready</div>
      <label>Pairing Code (Tap box to select):</label>
      <input id="codeBox" onclick="selectAndCopy('codeBox')" placeholder="Pairing code appears here..." />
      <button class="copy-btn" onclick="selectAndCopy('codeBox')">Select & Copy Pairing Code</button>
      <img id="qrImg" style="display:none" />
      <h3>Session ID (Jarvis;...):</h3>
      <textarea id="sessionBox" onclick="selectAndCopy('sessionBox')" placeholder="Session ID will appear here after linking..."></textarea>
      <button class="copy-btn" onclick="selectAndCopy('sessionBox')">Select & Copy Session ID</button>
      <script>
        function selectAndCopy(id) {
          const el = document.getElementById(id);
          if (!el || !el.value) {
            alert('Nothing to copy yet');
            return;
          }
          el.focus();
          el.select();
          el.setSelectionRange(0, el.value.length);
          let copied = false;
          try {
            copied = document.execCommand('copy');
          } catch {}
          if (copied) {
            document.getElementById('status').innerText = 'Copied to clipboard!';
          } else {
            document.getElementById('status').innerText = 'Text selected - tap Copy from menu';
          }
        }
        async function startQr() {
          document.getElementById('status').innerText = 'Generating QR...';
          const res = await fetch('/start');
          const data = await res.json();
          if (data.error) document.getElementById('status').innerText = 'Error: ' + data.error;
          poll();
        }
        async function requestPair() {
          const phone = document.getElementById('phone').value;
          document.getElementById('status').innerText = 'Requesting pairing code...';
          const res = await fetch('/pair?phone=' + encodeURIComponent(phone));
          const data = await res.json();
          if (data.error) {
            document.getElementById('status').innerText = 'Error: ' + data.error;
          }
          poll();
        }
        async function poll() {
          const r = await fetch('/status');
          const d = await r.json();
          if (d.pairingCode) document.getElementById('codeBox').value = d.pairingCode;
          if (d.status) document.getElementById('status').innerText = d.status;
          const img = document.getElementById('qrImg');
          if (d.qr) { img.src = d.qr; img.style.display = 'block'; } else { img.style.display = 'none'; }
          if (d.sessionId) {
            document.getElementById('sessionBox').value = d.sessionId;
            return;
          }
          setTimeout(poll, 2000);
        }
      </script>
    </body>
    </html>
  `);
}

app.get('/', renderPage);
app.get('/session', renderPage);

app.get('/start', async (req, res) => {
  try {
    const out = await createSocket('');
    res.json(out);
  } catch (e) {
    res.json({ error: e.message });
  }
});

app.get('/pair', async (req, res) => {
  try {
    const out = await createSocket(req.query.phone || '');
    res.json(out);
  } catch (e) {
    res.json({ error: e.message });
  }
});

app.get('/status', (req, res) => {
  res.json({ qr: latestQr, sessionId: latestSessionId, pairingCode: latestPairingCode, status: latestStatus });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Session site running on port', PORT));
