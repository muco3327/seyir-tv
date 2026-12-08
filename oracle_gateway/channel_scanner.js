const scanLock = require('./scan_lock');

/**

 * Seyir TV Autonomous Channel Scanner & Adaptive Match-Watch Worker

 * 

 * Runs as an independent background worker.

 * Adaptive Schedule:

 * - Match hours (Fri-Mon 16:00-00:30 Istanbul): scans every 5 mins

 * - Cup hours (Tue-Thu 19:00-00:00 Istanbul): scans every 10 mins

 * - Off-peak: scans every 120 mins

 */



const fs = require('fs');

const path = require('path');

const axios = require('axios');

const http = require('http');

const https = require('https');

const { execSync } = require('child_process');



const httpAgent = new http.Agent({ keepAlive: true, timeout: 5000 });

const httpsAgent = new https.Agent({ keepAlive: true, timeout: 5000, rejectUnauthorized: false });



const CHANNELS_FILE = path.join(__dirname, 'verified_channels.json');

const GATEWAY_RELOAD_URL = 'http://localhost:3000/api/channels/reload';

const NTFY_TOPIC = 'seyirtv-alarm-847291';
const MONITORED_CHANNELS = new Set(['beinsports1', 'trt1']);
const ALERT_STATE_FILE = path.join(__dirname, 'alert_state.json');

function loadAlertState() {
    try {
        if (fs.existsSync(ALERT_STATE_FILE)) return JSON.parse(fs.readFileSync(ALERT_STATE_FILE, 'utf-8'));
    } catch (_) {}
    return {};
}

function saveAlertState(state) {
    try { fs.writeFileSync(ALERT_STATE_FILE, JSON.stringify(state, null, 2), 'utf-8'); } catch (_) {}
}

async function sendNtfyAlert(title, message, priority = 'high', tags = 'rotating_light') {
    try {
        await axios.post(`https://ntfy.sh/${NTFY_TOPIC}`, message, {
            headers: { 'Title': title, 'Priority': priority, 'Tags': tags },
            timeout: 5000
        });
        console.log(`[NTFY] Sent: [${title}] ${message}`);
    } catch (e) {
        console.warn(`[NTFY] Failed:`, e.message);
    }
}

function readNewTail(filePath, prevSize = 0, maxBytes = 8192) {
    try {
        if (!fs.existsSync(filePath)) return { text: '', size: 0 };
        const stat = fs.statSync(filePath);
        if (stat.size <= prevSize) return { text: '', size: stat.size };
        const start = Math.max(prevSize, stat.size - maxBytes);
        const len = stat.size - start;
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(filePath, 'r');
        fs.readSync(fd, buf, 0, len, start);
        fs.closeSync(fd);
        return { text: buf.toString('utf-8'), size: stat.size };
    } catch (_) {
        return { text: '', size: prevSize };
    }
}

async function checkPm2AndGatewayHealth() {
    const alertState = loadAlertState();
    let changed = false;

    try {
        const pm2Home = '/home/ubuntu/.pm2';
        const pm2LogPath = path.join(pm2Home, 'pm2.log');
        const errLogPath = path.join(pm2Home, 'logs', 'seyir-gateway-error.log');

        const pm2Delta = readNewTail(pm2LogPath, alertState.pm2_log_size || 0);
        const errDelta = readNewTail(errLogPath, alertState.err_log_size || 0);
        const hadBaseline = typeof alertState.pm2_restarts === 'number';

        if (alertState.pm2_log_size !== pm2Delta.size) {
            alertState.pm2_log_size = pm2Delta.size;
            changed = true;
        }
        if (alertState.err_log_size !== errDelta.size) {
            alertState.err_log_size = errDelta.size;
            changed = true;
        }

        const raw = execSync('/usr/local/bin/pm2 jlist', {
            encoding: 'utf-8',
            timeout: 8000,
            env: { ...process.env, HOME: '/home/ubuntu', PM2_HOME: pm2Home }
        });
        const list = JSON.parse(raw || '[]');
        const gw = list.find(p => p.name === 'seyir-gateway');

        if (!gw) {
            if (!alertState.pm2_down) {
                alertState.pm2_down = true;
                changed = true;
                await sendNtfyAlert('SEYIR TV PM2 ALARM', 'seyir-gateway sureci PM2 listesinde bulunamadi!', 'high', 'rotating_light');
            }
        } else {
            const status = (gw.pm2_env && gw.pm2_env.status) || 'unknown';
            const restarts = (gw.pm2_env && typeof gw.pm2_env.restart_time === 'number') ? gw.pm2_env.restart_time : 0;
            const memMb = gw.monit && gw.monit.memory ? (gw.monit.memory / (1024 * 1024)).toFixed(1) : '?';

            if (status !== 'online') {
                if (!alertState.pm2_down) {
                    alertState.pm2_down = true;
                    changed = true;
                    await sendNtfyAlert('SEYIR TV PM2 ALARM', `seyir-gateway coktu/durdu! Durum: ${status}`, 'high', 'rotating_light');
                }
            } else if (alertState.pm2_down) {
                alertState.pm2_down = false;
                changed = true;
                await sendNtfyAlert('SEYIR TV PM2 DUZELDI', `seyir-gateway yeniden online (RAM: ${memMb} MB).`, 'default', 'white_check_mark');
            }

            if (hadBaseline && restarts > alertState.pm2_restarts) {
                const diff = restarts - alertState.pm2_restarts;
                let reason = 'Beklenmeyen restart';
                let isCrashOrOom = false;

                if (pm2Delta.text.includes('--max-memory-restart')) {
                    reason = '200 MB RAM limiti asildi (--max-memory-restart)';
                    isCrashOrOom = true;
                } else if (errDelta.text.includes('FATAL ERROR') || errDelta.text.includes('heap out of memory')) {
                    reason = 'V8 Heap OOM bellek tasmasi';
                    isCrashOrOom = true;
                } else if (pm2Delta.text.includes('SIGABRT') || pm2Delta.text.includes('SIGKILL') || pm2Delta.text.includes('SIGSEGV') || /exited with code \[[1-9]/.test(pm2Delta.text)) {
                    reason = 'Surec cokmesi (crash / signal)';
                    isCrashOrOom = true;
                }

                if (isCrashOrOom || status !== 'online') {
                    await sendNtfyAlert(
                        'SEYIR TV GATEWAY RESTART',
                        `seyir-gateway ${diff} kez yeniden basladi! Sebep: ${reason}. Guncel RAM: ${memMb} MB`,
                        'high',
                        'warning'
                    );
                }
            }

            if (alertState.pm2_restarts !== restarts) {
                alertState.pm2_restarts = restarts;
                changed = true;
            }
        }
    } catch (e) {
        console.warn('[PM2 Health] Check error:', e.message);
    }

    if (changed) saveAlertState(alertState);
}






const HIGH_PRIORITY_SEEDS = {

    beinsports1: [

        'https://css.d6e3eds5e065t5.help//hls/arda.m3u8'

    ],

    beinsports2: [

        'https://css.d6e3eds5e065t5.help//b2/tracks-v1a1/mono.m3u8'

    ],

    beinsports3: [

        'https://css.d6e3eds5e065t5.help//b3/tracks-v1a1/mono.m3u8'

    ],

    beinsports4: [

        'https://css.d6e3eds5e065t5.help//b4/tracks-v1a1/mono.m3u8'

    ],

    beinsports5: [

        'https://css.d6e3eds5e065t5.help//b5/tracks-v1a1/mono.m3u8'

    ],

    beinsportsmax1: [

        'https://css.d6e3eds5e065t5.help//bm1/tracks-v1a1/mono.m3u8'

    ],

    beinsportsmax2: [

        'https://css.d6e3eds5e065t5.help//bm2/tracks-v1a1/mono.m3u8'

    ],

    ssport1: [

        'https://css.d6e3eds5e065t5.help//ss/tracks-v1a1/mono.m3u8'

    ],

    ssport2: [

        'https://css.d6e3eds5e065t5.help//ss2/tracks-v1a1/mono.m3u8'

    ],

    aspor: [

        'https://css.d6e3eds5e065t5.help//aspor/tracks-v1a1/mono.m3u8'

    ],

    trtspor: [

        'https://trt.daioncdn.net/trtspor/master.m3u8?app=web'

    ],

    trt1: [

        'https://trt.daioncdn.net/trt-1/master.m3u8?app=web'

    ]

};



const COMMUNITY_SOURCES = [

    { name: 'akcagoz', url: 'https://raw.githubusercontent.com/batuhansabri55/AkcagozTV_Canli/main/tr.m3u' },

    { name: 'mahsun', url: 'https://raw.githubusercontent.com/kadirsener1/mahsun/main/playlist.m3u' },

    { name: 'lunedor', url: 'https://raw.githubusercontent.com/Lunedor/iptvTR/main/iptv_tum_kanallar.m3u' }

];



function normalizeChannelName(rawName) {

    if (!rawName) return '';

    return rawName.toLowerCase()

        .replace(/ı/g, 'i')

        .replace(/ğ/g, 'g')

        .replace(/ü/g, 'u')

        .replace(/ş/g, 's')

        .replace(/ö/g, 'o')

        .replace(/ç/g, 'c')

        .replace(/[^a-z0-9]/g, '');

}



function getChannelPriority(channelId) {
    const cid = (channelId || '').toLowerCase();
    // Tier 1: En kritik kanal: beinsports1 (en derin test, 6 yedek)
    if (cid === 'beinsports1') return { tier: 1, maxTest: 8, maxKeep: 6 };
    // Tier 2: beinsports2 - beinsports5 (4 yedek)
    if (cid.startsWith('beinsports') && ['2','3','4','5'].some(n => cid.includes(n)) && !cid.includes('max') && !cid.includes('haber')) {
        return { tier: 2, maxTest: 6, maxKeep: 4 };
    }
    // Tier 3: Diger Spor Kanallari (Exxen, Tivibu, Tabii, S Sport, Smart Spor, A Spor, vb. - 3 yedek)
    if (cid.includes('exxen') || cid.includes('tivibu') || cid.includes('tabii') || cid.includes('ssport') || cid.includes('smart') || cid.includes('aspor') || cid.includes('sport') || cid.includes('max')) {
        return { tier: 3, maxTest: 5, maxKeep: 3 };
    }
    // Tier 4: TRT Kanallari (trt1, trtspor, vb. - 2 yedek)
    if (cid.startsWith('trt')) return { tier: 4, maxTest: 4, maxKeep: 2 };
    // Tier 5: Normal kanallar (Ulusal, Haber, Sinema, Belgesel, Muzik) -> 1 calisan + 1 yedek yeterli!
    return { tier: 5, maxTest: 2, maxKeep: 1 };
}

function matchChannelId(rawName) {

    const n = normalizeChannelName(rawName);

    if (!n) return null;

    if (n.includes('bein') && n.includes('1') && !n.includes('haber') && !n.includes('max')) return 'beinsports1';

    if (n.includes('bein') && n.includes('2') && !n.includes('max')) return 'beinsports2';

    if (n.includes('bein') && n.includes('3') && !n.includes('max')) return 'beinsports3';

    if (n.includes('bein') && n.includes('4') && !n.includes('max')) return 'beinsports4';

    if (n.includes('bein') && n.includes('5') && !n.includes('max')) return 'beinsports5';

    if (n.includes('bein') && n.includes('max') && n.includes('1')) return 'beinsportsmax1';

    if (n.includes('bein') && n.includes('max') && n.includes('2')) return 'beinsportsmax2';

    if (n.includes('bein') && n.includes('haber')) return 'beinsportshaber';

    if (n.includes('ssport') && n.includes('1') && !n.includes('10')) return 'ssport1';

    if (n.includes('ssport') && (n.includes('2') || n.includes('plus2'))) return 'ssport2';

    if (n.includes('tivibu') && n.includes('1')) return 'tivibuspor1';

    if (n.includes('tivibu') && n.includes('2')) return 'tivibuspor2';

    if (n.includes('tivibu') && n.includes('3')) return 'tivibuspor3';

    if (n.includes('aspor')) return 'aspor';

    if (n.includes('trtspor')) return 'trtspor';

    if (n.includes('exxen') && n.includes('1')) return 'exxen1';

    if (n.includes('exxen') && n.includes('2')) return 'exxen2';

    return null;

}



// Convert Xtream raw TS stream link to direct HLS m3u8 link if applicable

function normalizeStreamLink(rawUrl) {

    if (!rawUrl) return rawUrl;

    const u = rawUrl.trim();

    // http://host:port/user/pass/ID -> http://host:port/live/user/pass/ID.m3u8

    const m = u.match(/^(https?:\/\/[^\/]+)\/([^\/]+)\/([^\/]+)\/(\d+)$/);

    if (m) {

        return `${m[1]}/live/${m[2]}/${m[3]}/${m[4]}.m3u8`;

    }

    return u;

}



function isRawTsStream(url) {
    if (!url) return false;
    const u = url.toLowerCase();
    return (
        (u.includes('output=ts') || u.includes('extension=ts') || u.includes('format=ts') || u.includes('live.php')) &&
        !u.includes('.m3u8') &&
        !u.includes('index.txt')
    );
}

async function readStreamSnippet(url, headers, timeoutMs, maxBytes = 65536) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await axios({
            method: 'get',
            url,
            headers,
            timeout: timeoutMs,
            signal: controller.signal,
            responseType: 'stream',
            httpAgent,
            httpsAgent,
            maxRedirects: 3,
            validateStatus: (status) => (status >= 200 && status < 300) || status === 206
        });

        const ct = (res.headers['content-type'] || '').toLowerCase();
        const status = res.status;

        return await new Promise((resolve) => {
            const chunks = [];
            let total = 0;
            let done = false;

            const finish = (ok) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                try { res.data.destroy(); } catch (_) {}
                resolve({
                    ok,
                    status,
                    ct,
                    text: Buffer.concat(chunks).toString('utf-8')
                });
            };

            if (isRawTsStream(url) && (ct.includes('video') || ct.includes('octet-stream') || ct.includes('mp2t'))) {
                finish(true);
                return;
            }

            res.data.on('data', (chunk) => {
                chunks.push(chunk);
                total += chunk.length;
                if (isRawTsStream(url) && total > 0) {
                    finish(true);
                    return;
                }
                if (total >= maxBytes) {
                    finish(true);
                }
            });

            res.data.on('end', () => finish(total > 0 || status === 200 || status === 206));
            res.data.on('error', () => finish(false));
        });
    } catch (e) {
        clearTimeout(timer);
        return { ok: false, status: 0, ct: '', text: '' };
    }
}

async function testStream(url, timeoutMs = 3000) {
    if (!url) return false;
    try {
        const u = new URL(url);
        const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
        };
        if (u.hostname.includes('ardastream') || u.hostname.includes('cfd') || u.hostname.includes('help')) {
            headers['Referer'] = 'https://mahsunsports57.xyz/';
            headers['Origin'] = 'https://mahsunsports57.xyz';
        } else if (u.hostname.includes('atomsport')) {
            headers['Referer'] = 'https://www.atomsportv512.top';
        } else if (u.hostname.includes('cdnlivetv')) {
            headers['Referer'] = 'https://cdnlivetv.tv/';
        }

        // Fast bounded stream probe: prevents hanging forever on infinite live TS streams
        const res = await readStreamSnippet(url, headers, timeoutMs, 65536);
        if (!res.ok) return false;

        if (!res.text.includes('#EXTM3U')) {
            return res.ct.includes('video') || res.ct.includes('mpegurl') || res.ct.includes('octet-stream') || res.text.includes('.ts') || isRawTsStream(url);
        }

        // Deep segment probe to weed out 401/403/404 Xtream traps
        const lines = res.text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
        if (lines.length === 0) return false;

        let segUrl = lines[0];
        try {
            segUrl = new URL(segUrl, url).href;
        } catch (e) {}

        const segHeaders = { ...headers, 'Range': 'bytes=0-1024' };
        try {
            const segU = new URL(segUrl);
            if (segU.hostname.includes('ardastream') || segU.hostname.includes('cfd') || segU.hostname.includes('help')) {
                segHeaders['Referer'] = 'https://mahsunsports57.xyz/';
            }
        } catch (_) {}

        const segRes = await readStreamSnippet(segUrl, segHeaders, 2500, 2048);
        return segRes.ok;
    } catch (e) {
        return false;
    }
}



async function runScan() {

    if (!scanLock.acquireLock('channel_scanner')) {

        console.log('[Worker] Scan lock busy or deferred, skipping channel scan.');

        return;

    }

    try {

    console.log(`[Worker] Starting channel scan at ${new Date().toISOString()}...`);

    let channels = [];

    try {

        channels = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf-8'));

    } catch (e) {

        console.error('[Worker] Failed to load verified_channels.json:', e.message);

        return;

    }



    const discovered = {};

    for (const [cid, sUrls] of Object.entries(HIGH_PRIORITY_SEEDS)) {

        discovered[cid] = new Set(sUrls);

    }

    for (const src of COMMUNITY_SOURCES) {

        try {

            const res = await axios.get(src.url, { timeout: 7000, httpAgent, httpsAgent });

            const lines = res.data.toString('utf-8').split('\n');

            let currentName = '';

            for (let i = 0; i < lines.length; i++) {

                const line = lines[i].trim();

                if (line.startsWith('#EXTINF:')) {

                    const comma = line.indexOf(',');

                    currentName = comma !== -1 ? line.substring(comma + 1).trim() : '';

                } else if (!line.startsWith('#') && (line.startsWith('http://') || line.startsWith('https://'))) {

                    const cid = matchChannelId(currentName);

                    if (cid) {

                        const rawStream = line.split('|')[0].trim();

                        const hlsStream = normalizeStreamLink(rawStream);

                        if (!discovered[cid]) discovered[cid] = new Set();

                        discovered[cid].add(hlsStream);

                        if (hlsStream !== rawStream) discovered[cid].add(rawStream);

                    }

                }

            }

        } catch (err) {

            console.warn(`[Worker] Playlist ${src.name} fetch warning:`, err.message);

        }

    }



    // Kanallari oncelik sirasina gore diz: beinsports1 en basta taranir
    channels.sort((a, b) => getChannelPriority(a.id).tier - getChannelPriority(b.id).tier);

    let updatedCount = 0;
    for (const ch of channels) {
        const priority = getChannelPriority(ch.id);

        const candidateSet = new Set();
        if (discovered[ch.id]) {
            for (const u of discovered[ch.id]) candidateSet.add(normalizeStreamLink(u));
        }
        for (const u of (ch.urls || [])) {
            candidateSet.add(normalizeStreamLink(u));
        }

        const candidateList = Array.from(candidateSet)
            .filter(u => u && !u.includes('atom.han') && !u.includes('ardatvgs') && !u.includes('150.230.29.27'))
            // Prefer HLS (.m3u8 / index.txt / .smil) over raw TS so HLS sources get tested and ranked first
            .sort((a, b) => (isRawTsStream(a) ? 1 : 0) - (isRawTsStream(b) ? 1 : 0));

        if (candidateList.length === 0) continue;

        // Oncelige gore aday testi (Oncelikli spor kanallari 5-8 adet, normal kanallar sadece 2)
        const toTest = candidateList.slice(0, priority.maxTest);
        const results = await Promise.allSettled(toTest.map(u => testStream(u, 2500)));

        const working = [];
        const failing = [];
        for (let j = 0; j < toTest.length; j++) {
            if (results[j].status === 'fulfilled' && results[j].value === true) {
                working.push(toTest[j]);
            } else {
                failing.push(toTest[j]);
            }
        }

        // Keep working HLS streams strictly ahead of working raw TS streams
        working.sort((a, b) => (isRawTsStream(a) ? 1 : 0) - (isRawTsStream(b) ? 1 : 0));

        for (const u of candidateList.slice(priority.maxTest)) {
            failing.push(u);
        }

        if (working.length > 0) {
            // Oncelige gore yedek siniri (Normal kanallarda 1 calisan + 1 yedek; sporda coklu)
            const reordered = [...working, ...failing].slice(0, priority.maxKeep + 1);
            ch.urls = reordered;
            updatedCount++;
        }

        // NTFY kritik kanal takibi (working.length === 0 iken de mutlaka calismali!)
        if (MONITORED_CHANNELS.has(ch.id)) {
            const isHealthy = working.length > 0;
            const alertState = loadAlertState();
            const wasDown = alertState[ch.id] === 'down';
            if (!isHealthy && !wasDown) {
                alertState[ch.id] = 'down';
                saveAlertState(alertState);
                await sendNtfyAlert('SEYIR TV ALARM', `${ch.name} (${ch.id}) tum kaynaklari koptu!`, 'high', 'rotating_light');
            } else if (isHealthy && wasDown) {
                alertState[ch.id] = 'up';
                saveAlertState(alertState);
                await sendNtfyAlert('SEYIR TV DUZELDI', `${ch.name} (${ch.id}) yayini geri geldi (${working.length} kaynak).`, 'default', 'white_check_mark');
            }
        }
    }

    // Atomic write to disk

    try {

        const tmpFile = CHANNELS_FILE + '.tmp';

        fs.writeFileSync(tmpFile, JSON.stringify(channels, null, 2), 'utf-8');

        fs.renameSync(tmpFile, CHANNELS_FILE);

        console.log(`[Worker] Scan complete. Updated channels saved to disk. Active channels: ${updatedCount}/${channels.length}`);



        // Signal Gateway to reload in-memory channel pool

        try {

            await axios.get(GATEWAY_RELOAD_URL, { timeout: 3000 });

            console.log('[Worker] Gateway in-memory reload signal sent successfully.');

        } catch (reloadErr) {

            console.log('[Worker] Gateway reload notification (gateway will read on next cycle).');

        }

        // End-to-end Gateway check for beinsports1 so gateway timeouts/502s also trigger ntfy!
        try {
            const gwResp = await axios.get('http://localhost:3000/channel/beinsports1.m3u8', {
                timeout: 6000,
                signal: AbortSignal.timeout(6000),
                maxRedirects: 0,
                validateStatus: (s) => s < 500
            });
            const gwOk = gwResp.status === 200 || gwResp.status === 302;
            const alertState = loadAlertState();
            if (!gwOk && alertState['gateway_beinsports1'] !== 'down') {
                alertState['gateway_beinsports1'] = 'down';
                saveAlertState(alertState);
                await sendNtfyAlert('SEYIR TV GATEWAY ALARM', `beIN Sports 1 Gateway yanit vermiyor (HTTP ${gwResp.status})!`, 'high', 'rotating_light');
            } else if (gwOk && alertState['gateway_beinsports1'] === 'down') {
                alertState['gateway_beinsports1'] = 'up';
                saveAlertState(alertState);
                await sendNtfyAlert('SEYIR TV GATEWAY DUZELDI', 'beIN Sports 1 Gateway yayini normale dondu.', 'default', 'white_check_mark');
            }
        } catch (gwErr) {
            const alertState = loadAlertState();
            if (alertState['gateway_beinsports1'] !== 'down') {
                alertState['gateway_beinsports1'] = 'down';
                saveAlertState(alertState);
                await sendNtfyAlert('SEYIR TV GATEWAY ALARM', `beIN Sports 1 Gateway zaman asimi / hata: ${gwErr.message}`, 'high', 'rotating_light');
            }
        }

        // PM2 / Gateway crash & OOM restart check
        await checkPm2AndGatewayHealth();

    } catch (e) {

        console.error('[Worker] Error saving channels:', e.message);

    }



    } finally {

        scanLock.releaseLock('channel_scanner');

    }

}



// Adaptive Interval Calculator based on Istanbul Time (UTC+3)

function getNextIntervalMs() {

    const now = new Date();

    // Istanbul UTC+3 offset

    const utcHours = now.getUTCHours();

    const utcDay = now.getUTCDay(); // 0: Sun, 1: Mon, ... 5: Fri, 6: Sat

    const trHours = (utcHours + 3) % 24;



    const isWeekendBlock = (utcDay === 5 || utcDay === 6 || utcDay === 0 || utcDay === 1); // Fri, Sat, Sun, Mon

    const isMatchHours = isWeekendBlock && (trHours >= 16 || trHours === 0); // 16:00 to 00:30



    const isMidweekBlock = (utcDay === 2 || utcDay === 3 || utcDay === 4); // Tue, Wed, Thu

    const isCupHours = isMidweekBlock && (trHours >= 19 || trHours === 23); // 19:00 to 00:00



    if (isMatchHours) {

        console.log(`[Scheduler] Active MATCH MODE (Fri-Mon 16:00-00:30 TR). Interval: 5 minutes.`);

        return 5 * 60 * 1000;

    } else if (isCupHours) {

        console.log(`[Scheduler] Active CUP MODE (Tue-Thu 19:00-00:00 TR). Interval: 10 minutes.`);

        return 10 * 60 * 1000;

    } else {

        console.log(`[Scheduler] Off-peak hours (${trHours}:00 TR). Interval: 120 minutes.`);

        return 120 * 60 * 1000;

    }

}



// Standalone CLI execution via cron or manual trigger
if (require.main === module) {
    (async () => {
        console.log("[Worker] Channel Scanner triggered for prioritized verification pass...");
        try {
            await runScan();
            console.log("[Worker] Scan completed successfully. Exiting cleanly.");
            process.exit(0);
        } catch (e) {
            console.error("[Worker] Execution error:", e.message);
            process.exit(1);
        }
    })();
}

module.exports = { runScan, checkPm2AndGatewayHealth };
