const scanLock = require('./scan_lock');
/**
 * Seyir TV Autonomous Channel Scanner & Multi-Source Recovery Worker
 *
 * Scans GitHub community playlists, Vavoo Turkey live directory, and verified VIP seeds.
 * Performs true streaming TS/HLS segment verification (0x47 / HTTP 200-206) with zero buffering bloat.
 * Adaptive Schedule (Istanbul UTC+3):
 * - Match hours (Fri-Mon 16:00-00:30 TR): every 5 mins
 * - Cup hours (Tue-Thu 19:00-00:00 TR): every 10 mins
 * - Regular hours: every 30 mins
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const http = require('http');
const https = require('https');

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 40, timeout: 5000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 40, timeout: 5000, rejectUnauthorized: false });

const CHANNELS_FILE = path.join(__dirname, 'verified_channels.json');
const ALERT_STATE_FILE = path.join(__dirname, 'alert_state.json');
const GATEWAY_RELOAD_URL = 'http://localhost:3000/api/channels/reload';
const NTFY_TOPIC = 'seyirtv-alarm-847291';
const MONITORED_CHANNELS = new Set(['beinsports1', 'trt1']);

async function sendNtfyAlert(title, message, priority = 'high', tags = 'rotating_light') {
    try {
        await axios.post(`https://ntfy.sh/${NTFY_TOPIC}`, message, {
            headers: { 'Title': title, 'Priority': priority, 'Tags': tags },
            timeout: 4000,
            signal: AbortSignal.timeout(4000)
        });
    } catch (_) {}
}

const HIGH_PRIORITY_SEEDS = {
    beinsports1: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivebs1.m3u8',
        'https://zeus645423.cfd/b1/index.txt',
        'http://31.43.191.125:8080/live/restream/restream/141359.m3u8'
    ],
    beinsports2: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivebs2.m3u8',
        'https://zeus645423.cfd/b2/index.txt',
        'http://31.43.191.125:8080/live/restream/restream/141363.m3u8'
    ],
    beinsports3: [
        'https://zeus645423.cfd/b3/index.txt',
        'http://31.43.191.125:8080/live/restream/restream/141365.m3u8',
        'https://andro.evrenesoglu101.click/checklist/androstreamlivebs3.m3u8'
    ],
    beinsports4: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivebs4.m3u8',
        'https://zeus645423.cfd/b4/index.txt',
        'http://31.43.191.125:8080/live/restream/restream/141366.m3u8'
    ],
    beinsports5: [
        'https://zeus645423.cfd/b5/index.txt',
        'https://andro.evrenesoglu101.click/checklist/androstreamlivebs5.m3u8'
    ],
    beinsportsmax1: [
        'https://zeus645423.cfd/b1max/index.txt'
    ],
    beinsportsmax2: [
        'https://zeus645423.cfd/b2max/index.txt'
    ],
    ssport1: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivess1.m3u8',
        'https://zeus645423.cfd/s1/index.txt',
        'http://31.43.191.125:8080/restream/restream/141402'
    ],
    ssport2: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivess2.m3u8',
        'https://zeus645423.cfd/s2/index.txt',
        'http://31.43.191.125:8080/restream/restream/141399'
    ],
    smartspor1: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivesm1.m3u8',
        'http://31.43.191.125:8080/restream/restream/141418'
    ],
    smartspor2: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivesm2.m3u8',
        'http://31.43.191.125:8080/restream/restream/141422'
    ],
    tivibuspor1: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivetb1.m3u8',
        'https://zeus645423.cfd/tivibu1/index.txt'
    ],
    tivibuspor2: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivetb2.m3u8',
        'https://zeus645423.cfd/tivibu2/index.txt'
    ],
    tivibuspor3: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivetb3.m3u8',
        'https://zeus645423.cfd/tivibu3/index.txt'
    ],
    tivibuspor4: [
        'https://andro.evrenesoglu101.click/checklist/androstreamlivetb4.m3u8',
        'https://65.108.239.207/t4/index.m3u8'
    ],
    eurosport2: [
        'http://31.43.191.125:8080/restream/restream/141379'
    ],
    fbtv: [
        'http://31.43.191.125:8080/restream/restream/141395'
    ],
    aspor: [
        'https://andro.evrenesoglu101.click/checklist/androstreamliveas.m3u8',
        'https://rnttwmjcin.turknet.ercdn.net/lcpmvefbyo/aspor/aspor.m3u8',
        'https://trkvz-live.ercdn.net/asportv/asportv.m3u8'
    ],
    trtspor: [
        'https://trt.daioncdn.net/trtspor/master.m3u8?app=web',
        'https://tv-trtspor1.medya.trt.com.tr/master_1080.m3u8'
    ],
    trt1: [
        'https://tv-trt1.medya.trt.com.tr/master_1080.m3u8',
        'https://trt.daioncdn.net/trt-1/master.m3u8?app=web'
    ],
    tv8: [
        'https://rkhubpaomb.turknet.ercdn.net/fwjkgpasof/tv8/tv8_720p.m3u8',
        'https://rkhubpaomb.turknet.ercdn.net/fwjkgpasof/tv8/tv8_1080p.m3u8'
    ],
    beinmoviesaction: [
        'http://65.108.239.207/bsaction1/index.m3u8'
    ],
    beinmoviesfamily: [
        'http://65.108.239.207/bsfamily/index.m3u8'
    ],
    beinmoviespremiere: [
        'http://65.108.239.207/bspremier1/index.m3u8'
    ],
    beinmoviesstars: [
        'http://65.108.239.207/bsstars/index.m3u8'
    ],
    sinemaaile: [
        'http://65.108.239.207/sinemaaile/index.m3u8'
    ],
    sinemaaksiyon: [
        'http://65.108.239.207/sinemaaksiyon/index.m3u8'
    ]
};

const COMMUNITY_SOURCES = [
    { name: 'akcagoz', url: 'https://raw.githubusercontent.com/batuhansabri55/AkcagozTV_Canli/main/tr.m3u' },
    { name: 'mahsun', url: 'https://raw.githubusercontent.com/kadirsener1/mahsun/main/playlist.m3u' },
    { name: 'lunedor', url: 'https://raw.githubusercontent.com/Lunedor/iptvTR/main/iptv_tum_kanallar.m3u' }
];

const VAVOO_INDEX_URL = 'https://www2.vavoo.to/live2/index?country=turkey';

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

function matchChannelId(rawName) {
    const n = normalizeChannelName(rawName);
    if (!n) return null;

    // Eurosport checked before international/euro exclusion
    if (n.includes('eurosport1') || n === 'eurosport') return 'eurosport1';
    if (n.includes('eurosport2')) return 'eurosport2';

    // Exclude obvious foreign/backup variants that don't belong to primary Turkish slots
    if (n.includes('france') || n.includes('bulgaria') || n.includes('croatia') || n.includes('arabia') ||
        n.includes('avrupa') || n.includes('europa') || n.includes('international') || n.includes('int') ||
        n.includes('hevc') || n.includes('h265')) {
        return null;
    }

    // beIN Sports
    if (n.includes('beinmax1') || n.includes('beinsportsmax1') || n.includes('beinsportmax1')) return 'beinsportsmax1';
    if (n.includes('beinmax2') || n.includes('beinsportsmax2') || n.includes('beinsportmax2')) return 'beinsportsmax2';
    if (n.includes('beinsportshaber') || n.includes('beinhaber')) return 'beinsportshaber';
    if ((n.includes('beinsports1') || n.includes('beinsport1') || (n.includes('bein') && n.includes('1'))) && !n.includes('max') && !n.includes('10')) return 'beinsports1';
    if ((n.includes('beinsports2') || n.includes('beinsport2') || (n.includes('bein') && n.includes('2'))) && !n.includes('max') && !n.includes('movies') && !n.includes('box')) return 'beinsports2';
    if ((n.includes('beinsports3') || n.includes('beinsport3') || (n.includes('bein') && n.includes('3'))) && !n.includes('max') && !n.includes('movies') && !n.includes('box')) return 'beinsports3';
    if ((n.includes('beinsports4') || n.includes('beinsport4') || (n.includes('bein') && n.includes('4'))) && !n.includes('max') && !n.includes('movies')) return 'beinsports4';
    if ((n.includes('beinsports5') || n.includes('beinsport5') || (n.includes('bein') && n.includes('5'))) && !n.includes('max') && !n.includes('movies')) return 'beinsports5';

    // Spor
    if (n.includes('ssport1') || (n.includes('ssport') && !n.includes('2') && !n.includes('3') && !n.includes('4') && !n.includes('5') && !n.includes('10'))) return 'ssport1';
    if (n.includes('ssport2') || n.includes('ssportplus2')) return 'ssport2';
    if (n.includes('trtsporyildiz') || n.includes('trtyildiz') || n.includes('trtspor2')) return 'trtsporyildiz';
    if (n.includes('trtspor')) return 'trtspor';
    if (n.includes('aspor') && !n.includes('radyo')) return 'aspor';
    if (n.includes('smartspor1') || n.includes('sporsmart1') || n === 'smartspor') return 'smartspor1';
    if (n.includes('smartspor2') || n.includes('sporsmart2')) return 'smartspor2';
    if (n.includes('tivibuspor1') || n === 'tivibuspor') return 'tivibuspor1';
    if (n.includes('tivibuspor2')) return 'tivibuspor2';
    if (n.includes('tivibuspor3')) return 'tivibuspor3';
    if (n.includes('tivibuspor4')) return 'tivibuspor4';
    if (n.includes('exxen1') || n.includes('exxensports1') || n.includes('exxenspor1')) return 'exxen1';
    if (n.includes('exxen2') || n.includes('exxensports2') || n.includes('exxenspor2')) return 'exxen2';
    if (n.includes('exxen3') || n.includes('exxensports3') || n.includes('exxenspor3')) return 'exxen3';
    if (n.includes('exxen4') || n.includes('exxensports4') || n.includes('exxenspor4')) return 'exxen4';
    if (n.includes('exxen5') || n.includes('exxensports5') || n.includes('exxenspor5')) return 'exxen5';
    if (n.includes('tabiispor1') || n.includes('tabispor1')) return 'tabiispor1';
    if (n.includes('tabiispor2') || n.includes('tabispor2')) return 'tabiispor2';
    if (n.includes('tabiispor3') || n.includes('tabispor3')) return 'tabiispor3';
    if (n.includes('fbtv') || n.includes('fenerbahce')) return 'fbtv';
    if (n.includes('gstv') || n.includes('galatasaray')) return 'gstv';
    if (n.includes('htspor')) return 'htspor';
    if (n.includes('tv85') || n.includes('tv8bucuk')) return 'tv85';

    // Ulusal
    if (n === 'trt1' || n === 'trt1hd' || n === 'trt1fhd' || n === 'trt14k' || n.startsWith('trt1')) return 'trt1';
    if (n.startsWith('atv') && !n.includes('haber') && !n.includes('minika')) return 'atv';
    if (n.startsWith('kanald')) return 'kanald';
    if (n.startsWith('showtv') || n === 'show' || n.startsWith('showhd') || n.startsWith('showfhd')) return 'showtv';
    if (n.startsWith('startv') || n === 'star' || n.startsWith('starhd') || n.startsWith('starfhd')) return 'startv';
    if (n.startsWith('nowtv') || n === 'now' || n.startsWith('nowhd') || n.startsWith('foxtv') || n === 'fox') return 'nowtv';
    if (n.startsWith('tv8') && !n.includes('tv85') && !n.includes('bucuk')) return 'tv8';
    if (n.startsWith('kanal7')) return 'kanal7';
    if (n.startsWith('beyaztv') || n === 'beyaz') return 'beyaztv';
    if (n === 'tv360' || n === '360tv' || n === '360' || n.startsWith('tv360')) return 'tv360';
    if (n.startsWith('teve2')) return 'teve2';

    // Haber
    if (n.startsWith('ahaber')) return 'ahaber';
    if (n.includes('cnnturk')) return 'cnnturk';
    if (n.includes('ekoltv')) return 'ekoltv';
    if (n.includes('haberglobal')) return 'haberglobal';
    if (n.includes('haberturk')) return 'haberturk';
    if (n.includes('halktv')) return 'halktv';
    if (n.includes('kanal24') || n.startsWith('24tv')) return 'kanal24';
    if (n === 'ntv' || n === 'ntvhd' || n === 'ntvfhd') return 'ntv';
    if (n.includes('sozcutv') || n.includes('sozcu')) return 'sozcutv';
    if (n.includes('tele1')) return 'tele1';
    if (n.includes('trthaber')) return 'trthaber';
    if (n.includes('tv100')) return 'tv100';

    // Belgesel
    if (n.includes('discoverychannel') || (n.includes('discovery') && !n.includes('science'))) return 'discovery';
    if (n.includes('dmax')) return 'dmax';
    if ((n.includes('natgeo') || n.includes('nationalgeographic')) && !n.includes('wild')) return 'natgeo';
    if (n.includes('natgeowild') || n.includes('natgeow')) return 'natgeowild';
    if (n.includes('tarihtv')) return 'tarihtv';
    if (n === 'tlc' || n.startsWith('tlchd') || n.startsWith('tlcfhd')) return 'tlc';
    if (n.includes('trtbelgesel')) return 'trtbelgesel';

    // Sinema & Dizi
    if ((n.includes('beinmoviesaction') || n.includes('moviesaction')) && !n.includes('2')) return 'beinmoviesaction';
    if (n.includes('beinmoviesfamily') || n.includes('moviesfamily')) return 'beinmoviesfamily';
    if ((n.includes('beinmoviespremiere') || n.includes('moviespremiere') || n.includes('beinmoviespremier')) && !n.includes('2')) return 'beinmoviespremiere';
    if (n.includes('beinmoviesstars') || n.includes('moviesstars')) return 'beinmoviesstars';
    if (n.includes('filmbox')) return 'filmbox';
    if (n.includes('sinemaaile') && !n.includes('2')) return 'sinemaaile';
    if (n.includes('sinemaaksiyon') && !n.includes('2')) return 'sinemaaksiyon';
    if ((n === 'sinematv' || n.startsWith('sinematvhd') || n.startsWith('sinematv1')) && !n.includes('aile') && !n.includes('aksiyon')) return 'sinematv';

    // Cocuk
    if (n.includes('cartoonnetwork') || n.includes('cartoon')) return 'cartoonnetwork';
    if (n.includes('minikacocuk')) return 'minikacocuk';
    if (n.includes('minikago') && !n.includes('cocuk')) return 'minikago';
    if (n.includes('trtcocuk')) return 'trtcocuk';

    // Muzik
    if (n.includes('dreamtv')) return 'dreamtv';
    if (n.includes('kralpop')) return 'kralpop';
    if (n.includes('numberone') || n.includes('nr1')) return 'numberone';
    if (n.includes('powertv')) return 'powertv';
    if (n.includes('trtmuzik')) return 'trtmuzik';

    return null;
}

function normalizeStreamLink(rawUrl) {
    if (!rawUrl) return rawUrl;
    const u = rawUrl.trim();
    const m = u.match(/^(https?:\/\/[^\/]+)\/([^\/]+)\/([^\/]+)\/(\d+)$/);
    if (m && !u.includes('/restream/')) {
        return `${m[1]}/live/${m[2]}/${m[3]}/${m[4]}.m3u8`;
    }
    return u;
}

function getStreamHeaders(url) {
    if (url && url.includes('vavoo.to')) {
        return { 'User-Agent': 'VAVOO/2.6' };
    }
    if (url && url.includes('zeus')) {
        return { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' };
    }
    const headers = {
        'User-Agent': (url && (url.includes('tomtv') || url.includes('/live/') || url.includes(':25461') || url.includes(':8080') || url.includes('mdmfista') || url.includes('deat1') || url.includes('eempiree') || url.includes('Celalustun') || url.includes('LiudmilaSheremet')))
            ? 'IPTVSmartersPro/3.1.5 (Linux; Android 12)'
            : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    };
    try {
        const u = new URL(url);
        if (u.hostname.includes('evrenesoglu') || u.hostname.includes('andro') || u.hostname.includes('ardastream') || u.hostname.endsWith('.help') || u.hostname.includes('ladyboy')) {
            headers['Referer'] = 'https://mahsunsports57.xyz/';
            headers['Origin'] = 'https://mahsunsports57.xyz';
        } else if (u.hostname.includes('atomsport')) {
            headers['Referer'] = 'https://www.atomsportv512.top';
        } else if (u.hostname.includes('cdnlivetv')) {
            headers['Referer'] = 'https://cdnlivetv.tv/';
        }
    } catch (_) {}
    return headers;
}

async function resolveNestedStreamUrl(urlStr) {
    if (!urlStr || !urlStr.includes('raw.githubusercontent.com') || !urlStr.endsWith('.m3u8')) {
        return urlStr;
    }
    try {
        const res = await axios.get(urlStr, {
            timeout: 3000,
            maxContentLength: 262144,
            signal: AbortSignal.timeout(3000),
            httpAgent,
            httpsAgent
        });
        const lines = String(res.data).split(/\r?\n/);
        for (const l of lines) {
            const line = l.trim();
            if (!line.startsWith('#') && (line.startsWith('http://') || line.startsWith('https://'))) {
                return line;
            }
        }
    } catch (_) {}
    return urlStr;
}

async function testStream(url, timeoutMs = 2800, depth = 0) {
    if (!url || depth > 2) return false;
    try {
        const headers = getStreamHeaders(url);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        const res = await axios({
            method: 'get',
            url: url,
            headers: headers,
            timeout: timeoutMs,
            signal: ctrl.signal,
            responseType: 'stream',
            httpAgent,
            httpsAgent,
            maxRedirects: 5,
            validateStatus: (status) => status >= 200 && status < 400
        });

        const ct = (res.headers['content-type'] || '').toLowerCase();
        const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) ? res.request.res.responseUrl : url;

        const buf = await new Promise((resolve) => {
            const chunks = [];
            let total = 0;
            const done = () => {
                try { res.data.destroy(); } catch (_) {}
                resolve(Buffer.concat(chunks));
            };
            res.data.on('data', (chunk) => {
                chunks.push(chunk);
                total += chunk.length;
                if (total >= 8192) done();
            });
            res.data.on('end', done);
            res.data.on('error', done);
            setTimeout(done, Math.min(1800, timeoutMs));
        });
        clearTimeout(timer);

        const text = buf.toString('utf-8');
        if (text.includes('#EXTM3U')) {
            const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
            if (lines.length === 0) return false;
            let nextUrl = lines[lines.length - 1];
            try {
                nextUrl = new URL(nextUrl, finalUrl).href;
            } catch (_) {}

            if (text.includes('#EXT-X-STREAM-INF') || nextUrl.includes('.m3u8') || nextUrl.includes('index.txt')) {
                return await testStream(nextUrl, timeoutMs, depth + 1);
            }

            // Probe actual media segment throughput (Range: 128KB, require >= 1800 kbps)
            const segCtrl = new AbortController();
            const segTimer = setTimeout(() => segCtrl.abort(), timeoutMs);
            const segT0 = Date.now();
            try {
                const segRes = await axios({
                    method: 'get',
                    url: nextUrl,
                    headers: { ...getStreamHeaders(nextUrl), 'Range': 'bytes=0-131071' },
                    timeout: timeoutMs,
                    signal: segCtrl.signal,
                    responseType: 'stream',
                    httpAgent,
                    httpsAgent,
                    maxRedirects: 3,
                    validateStatus: (status) => (status >= 200 && status < 300) || status === 206
                });
                const { bytes, durationMs } = await new Promise((r) => {
                    let b = 0;
                    const endSeg = () => {
                        const dur = Date.now() - segT0;
                        try { segRes.data.destroy(); } catch (_) {}
                        r({ bytes: b, durationMs: Math.max(dur, 1) });
                    };
                    segRes.data.on('data', c => {
                        b += c.length;
                        if (b >= 131072) endSeg();
                    });
                    segRes.data.on('end', endSeg);
                    segRes.data.on('error', () => r({ bytes: 0, durationMs: 1 }));
                    setTimeout(endSeg, Math.min(2200, timeoutMs));
                });
                clearTimeout(segTimer);
                const speedKbps = Math.round((bytes * 8) / (durationMs / 1000) / 1000);
                return bytes >= 32768 && speedKbps >= 1800;
            } catch (_) {
                clearTimeout(segTimer);
                return false;
            }
        }

        // Raw TS / live video verification
        const trimmed = text.trim();
        if (trimmed.startsWith('<') || ct.includes('text/html') || ct.includes('application/json')) {
            return false;
        }
        return buf.length > 0 && (buf[0] === 0x47 || ct.includes('video') || ct.includes('octet-stream'));
    } catch (_) {
        return false;
    }
}

const CATEGORY_PRIORITY = {
    'beIN Sports': 1, 'Spor': 2, 'Ulusal': 3, 'Haber': 4,
    'Sinema & Dizi': 5, 'Belgesel': 6, 'Çocuk': 7, 'Müzik': 8
};

function sortChannels(channels) {
    if (!Array.isArray(channels)) return [];
    return channels.sort((a, b) => {
        const catA = CATEGORY_PRIORITY[a.category] || 99;
        const catB = CATEGORY_PRIORITY[b.category] || 99;
        if (catA !== catB) return catA - catB;
        if (a.category === 'beIN Sports' && b.category === 'beIN Sports') {
            const order = ['beinsports1', 'beinsports2', 'beinsports3', 'beinsports4', 'beinsports5', 'beinsportsmax1', 'beinsportsmax2', 'beinsportshaber'];
            const ia = order.indexOf(a.id), ib = order.indexOf(b.id);
            if (ia !== -1 && ib !== -1) return ia - ib;
        }
        if (a.category === 'Spor' && b.category === 'Spor') {
            const order = ['ssport1', 'ssport2', 'trtspor', 'trtsporyildiz', 'aspor', 'eurosport1', 'eurosport2', 'exxen1', 'exxen2', 'exxen3', 'exxen4', 'exxen5', 'smartspor1', 'smartspor2', 'tabiispor1', 'tabiispor2', 'tabiispor3', 'tivibuspor1', 'tivibuspor2', 'tivibuspor3', 'tivibuspor4', 'htspor', 'tv85', 'fbtv', 'gstv'];
            const ia = order.indexOf(a.id), ib = order.indexOf(b.id);
            if (ia !== -1 && ib !== -1) return ia - ib;
        }
        return 0;
    });
}

function sourcePriorityScore(u) {
    if (!u) return 0;
    if (u.includes('medya.trt.com.tr') || u.includes('trt.daioncdn.net')) return 120;
    if (u.includes('evrenesoglu101.click')) return 110;
    if (u.includes('zeus645423.cfd') || u.includes('zeus')) return 105;
    if (u.includes('ercdn.net') || u.includes('daioncdn.net')) return 100;
    if (u.includes('31.43.191.125:8080/live/restream/')) return 95;
    if (u.includes('65.108.239.207')) return 90;
    if (u.includes(':8080/restream')) return 85;
    if (u.includes('bozztv.com') || u.includes('duhnet.tv') || u.includes('powerapp.com.tr') || u.includes('radyotvonline.com') || u.includes('fasttvcdn.com')) return 80;
    if (u.includes('vavoo.to')) return 65;
    if (u.includes('deat1.com') || u.includes('me.mdmfista.com')) return 50;
    if (u.includes('eempiree.com') || u.includes('tomtv.eu')) return 40;
    return 20;
}

async function runScan() {
    if (!scanLock.acquireLock('channel_scanner')) {
        console.log('[Worker] Scan lock busy or deferred, skipping channel scan.');
        return;
    }
    try {
        console.log(`[Worker] Starting full 80-channel autonomous scan at ${new Date().toISOString()}...`);
        let channels = [];
        try {
            channels = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf-8'));
        } catch (e) {
            console.error('[Worker] Failed to load verified_channels.json:', e.message);
            return;
        }

        const discovered = {};
        const addDiscovered = (cid, url) => {
            if (!cid || !url) return;
            if (!cid.startsWith('trt') && (url.includes('trt') || url.includes('daioncdn.net/trt') || url.includes('medya.trt.com.tr'))) {
                return;
            }
            if (!discovered[cid]) discovered[cid] = new Set();
            discovered[cid].add(url);
        };

        for (const [cid, sUrls] of Object.entries(HIGH_PRIORITY_SEEDS)) {
            sUrls.forEach(u => addDiscovered(cid, u));
        }

        // 1. Scan GitHub community playlists concurrently
        await Promise.allSettled(COMMUNITY_SOURCES.map(async (src) => {
            try {
                const res = await axios.get(src.url, { timeout: 6000, signal: AbortSignal.timeout(6000), maxContentLength: 5 * 1024 * 1024, httpAgent, httpsAgent });
                const lines = String(res.data).split(/\r?\n/);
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
                            addDiscovered(cid, normalizeStreamLink(rawStream));
                        }
                    }
                }
            } catch (err) {
                console.warn(`[Worker] Playlist ${src.name} fetch warning:`, err.message);
            }
        }));

        // 2. Scan Vavoo Turkey live directory as dynamic fallback pool
        try {
            const vRes = await axios.get(VAVOO_INDEX_URL, {
                headers: { 'User-Agent': 'VAVOO/2.6' },
                timeout: 7000,
                signal: AbortSignal.timeout(7000),
                httpAgent,
                httpsAgent
            });
            const vList = Array.isArray(vRes.data) ? vRes.data : [];
            const perChannelVavoo = {};
            for (const item of vList) {
                const grp = (item.group || '').toLowerCase();
                if (grp && !grp.includes('turkey')) continue;
                const name = (item.name || '').trim();
                const cid = matchChannelId(name);
                if (cid && item.url) {
                    if (!perChannelVavoo[cid]) perChannelVavoo[cid] = [];
                    // Prefer reliable Vavoo group (7)/(6)/FHD/HD first
                    const rank = name.includes('(7)') ? 3 : (name.includes('(6)') ? 2 : (name.includes('FHD') || name.includes('HD') ? 1 : 0));
                    perChannelVavoo[cid].push({ url: item.url, rank });
                }
            }
            for (const [cid, arr] of Object.entries(perChannelVavoo)) {
                arr.sort((a, b) => b.rank - a.rank);
                for (const item of arr.slice(0, 2)) {
                    addDiscovered(cid, item.url);
                }
            }
            console.log(`[Worker] Vavoo directory indexed for ${Object.keys(perChannelVavoo).length} channels.`);
        } catch (vErr) {
            console.warn('[Worker] Vavoo fetch warning:', vErr.message);
        }

        let alertState = {};
        try { alertState = JSON.parse(fs.readFileSync(ALERT_STATE_FILE, 'utf-8')); } catch (_) {}

        let updatedCount = 0;
        const BATCH_SIZE = 8;
        for (let i = 0; i < channels.length; i += BATCH_SIZE) {
            const batch = channels.slice(i, i + BATCH_SIZE);
            await Promise.allSettled(batch.map(async (ch) => {
                const isTrtOfficial = ch.id.startsWith('trt') && ch.id !== 'trtsporyildiz';
                const candidateSet = new Set();
                if (discovered[ch.id]) {
                    for (const u of discovered[ch.id]) candidateSet.add(u);
                }
                for (const u of (ch.urls || [])) {
                    candidateSet.add(normalizeStreamLink(u));
                }

                // Filter out dead wrappers, loopbacks, expired static domains, and TRT cross-contamination
                const filtered = Array.from(candidateSet).filter(u =>
                    u &&
                    !u.includes('atom.han') &&
                    !u.includes('ardatvgs') &&
                    !u.includes('150.230.29.27') &&
                    !u.includes('d6e3ess6e065r5.help') &&
                    !u.includes('d6e3eds5e065t5.help') &&
                    !u.includes('nord.ayakkabiparti.lol') &&
                    !u.includes('prectv5.sbs') &&
                    (ch.id.startsWith('trt') || (!u.includes('trt') && !u.includes('daioncdn.net/trt') && !u.includes('medya.trt.com.tr')))
                );

                if (filtered.length === 0) return;

                filtered.sort((a, b) => sourcePriorityScore(b) - sourcePriorityScore(a));

                // Resolve nested github wrapper URLs for top candidates & deduplicate
                const resolvedList = [];
                for (const u of filtered.slice(0, 12)) {
                    const resolved = await resolveNestedStreamUrl(u);
                    if (resolved && !resolvedList.includes(resolved)) resolvedList.push(resolved);
                }

                const working = [];
                const failing = [];

                // Test up to 10 candidates in 2-item steps; stop early once 2 working streams verified (unless primary needs replacement check)
                for (let k = 0; k < resolvedList.length && k < 10; k += 2) {
                    const pair = resolvedList.slice(k, k + 2);
                    const resPair = await Promise.all(pair.map(u => testStream(u, 2500)));
                    for (let p = 0; p < pair.length; p++) {
                        if (resPair[p]) working.push(pair[p]);
                        else failing.push(pair[p]);
                    }
                    if (working.length >= 2) {
                        for (const rest of resolvedList.slice(k + 2)) failing.push(rest);
                        break;
                    }
                }

                // For Turkish official TRT channels, keep official medya.trt.com.tr / trt.daioncdn.net at front for Turkish Direct Bypass redirect
                // while placing verified non-geoblocked backups right behind
                if (isTrtOfficial) {
                    const officialTrt = resolvedList.filter(u => u.includes('medya.trt.com.tr') || u.includes('trt.daioncdn.net'));
                    const nonTrtWorking = working.filter(u => !officialTrt.includes(u));
                    const trtRest = failing.filter(u => !officialTrt.includes(u));
                    ch.urls = [...officialTrt, ...nonTrtWorking, ...trtRest].slice(0, 10);
                    if (officialTrt.length > 0 || nonTrtWorking.length > 0) updatedCount++;
                } else if (working.length > 0) {
                    const isHls = (u) => u.includes('.m3u8') || u.includes('index.txt') || u.includes('.smil');
                    const hlsWorking = working.filter(isHls);
                    const tsWorking = working.filter(u => !isHls(u));
                    const hlsFailing = failing.filter(isHls);
                    const tsFailing = failing.filter(u => !isHls(u));
                    ch.urls = [...hlsWorking, ...tsWorking, ...hlsFailing, ...tsFailing].slice(0, 12);
                    updatedCount++;
                }

                if (MONITORED_CHANNELS.has(ch.id)) {
                    const isHealthy = working.length > 0;
                    const wasDown = alertState[ch.id] === 'down';
                    if (!isHealthy && !wasDown) {
                        alertState[ch.id] = 'down';
                        await sendNtfyAlert('SEYIR TV ALARM', `${ch.name} (${ch.id}) tum kaynaklari koptu!`, 'high', 'rotating_light');
                    } else if (isHealthy && wasDown) {
                        alertState[ch.id] = 'up';
                        await sendNtfyAlert('SEYIR TV DUZELDI', `${ch.name} (${ch.id}) yayini geri geldi (${working.length} kaynak).`, 'default', 'white_check_mark');
                    }
                }
            }));
            console.log(`[Worker] Progress: ${Math.min(i + BATCH_SIZE, channels.length)}/${channels.length} channels scanned...`);
        }

        try { fs.writeFileSync(ALERT_STATE_FILE, JSON.stringify(alertState, null, 2), 'utf-8'); } catch (_) {}

        const sorted = sortChannels(channels);

        // Atomic write to disk
        try {
            const tmpFile = CHANNELS_FILE + '.tmp';
            fs.writeFileSync(tmpFile, JSON.stringify(sorted, null, 2), 'utf-8');
            fs.renameSync(tmpFile, CHANNELS_FILE);
            console.log(`[Worker] Scan complete. Verified active channels: ${updatedCount}/${sorted.length}`);

            try {
                await axios.get(GATEWAY_RELOAD_URL, { timeout: 3000 });
                console.log('[Worker] Gateway in-memory reload signal sent successfully.');
            } catch (reloadErr) {
                console.log('[Worker] Gateway reload notification failed:', reloadErr.message);
            }
        } catch (e) {
            console.error('[Worker] Error saving channels:', e.message);
        }

    } finally {
        scanLock.releaseLock('channel_scanner');
    }
}

function getNextIntervalMs() {
    const now = new Date();
    const utcHours = now.getUTCHours();
    const utcDay = now.getUTCDay();
    const trHours = (utcHours + 3) % 24;

    const isWeekendBlock = (utcDay === 5 || utcDay === 6 || utcDay === 0 || utcDay === 1);
    const isMatchHours = isWeekendBlock && (trHours >= 16 || trHours === 0);

    const isMidweekBlock = (utcDay === 2 || utcDay === 3 || utcDay === 4);
    const isCupHours = isMidweekBlock && (trHours >= 19 || trHours === 23);

    if (isMatchHours) {
        console.log(`[Scheduler] Active MATCH MODE (Fri-Mon 16:00-00:30 TR). Interval: 5 minutes.`);
        return 5 * 60 * 1000;
    } else if (isCupHours) {
        console.log(`[Scheduler] Active CUP MODE (Tue-Thu 19:00-00:00 TR). Interval: 10 minutes.`);
        return 10 * 60 * 1000;
    } else {
        console.log(`[Scheduler] Regular hours (${trHours}:00 TR). Interval: 30 minutes.`);
        return 30 * 60 * 1000;
    }
}

let timer = null;
function scheduleNext() {
    const delay = getNextIntervalMs();
    clearTimeout(timer);
    timer = setTimeout(async () => {
        try {
            await runScan();
        } catch (err) {
            console.error('[Worker] Scan error:', err.message);
        }
        scheduleNext();
    }, delay);
}

if (require.main === module) {
    (async () => {
        console.log('[Worker] Channel Scanner starting initial run...');
        try {
            await runScan();
        } catch (e) {
            console.error('[Worker] Initial run error:', e.message);
        }
        scheduleNext();
    })();
}

module.exports = { runScan };
