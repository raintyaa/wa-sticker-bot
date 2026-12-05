import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { sendAudioSticker } from './audio-sticker.js';
import {
    extractAudioToOpus,
    imageToWebp,
    isAnimatedWebp,
    videoToWebp,
} from './media.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const STICKER_CMD_RE = /^\.(s|stiker|sa|stikersuara)(?:\s+(.+))?$/i;

export function parseStickerCommand(body) {
    if (typeof body !== 'string') {
        return { isStickerCmd: false, mode: null, args: '' };
    }

    const match = body.trim().match(STICKER_CMD_RE);
    if (!match) {
        return { isStickerCmd: false, mode: null, args: '' };
    }

    const cmd = match[1].toLowerCase();
    const mode = cmd === 'sa' || cmd === 'stikersuara' ? 'audio' : 'auto';
    return {
        isStickerCmd: true,
        mode,
        args: (match[2] || '').trim(),
    };
}

export function unwrapMessage(message) {
    let current = message;
    while (current) {
        if (current.deviceSentMessage?.message) {
            current = current.deviceSentMessage.message;
        } else if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
        } else if (current.viewOnceMessage?.message) {
            current = current.viewOnceMessage.message;
        } else if (current.viewOnceMessageV2?.message) {
            current = current.viewOnceMessageV2.message;
        } else if (current.viewOnceMessageV2Extension?.message) {
            current = current.viewOnceMessageV2Extension.message;
        } else if (current.documentWithCaptionMessage?.message) {
            current = current.documentWithCaptionMessage.message;
        } else if (current.editedMessage?.message) {
            current = current.editedMessage.message;
        } else {
            break;
        }
    }
    return current || null;
}

export function extractMessageText(message) {
    const m = unwrapMessage(message);
    if (!m) return '';
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        ''
    );
}

export function shouldHandleMessage(msg) {
    if (!msg?.key?.fromMe) return false;
    return parseStickerCommand(extractMessageText(msg.message)).isStickerCmd;
}

function detectMediaKind(m) {
    if (!m) return null;
    if (m.imageMessage) return 'image';
    if (m.videoMessage) return 'video';
    if (m.stickerMessage) return 'sticker';
    if (m.audioMessage) return 'audio';
    if (m.documentMessage) {
        const mime = m.documentMessage.mimetype || '';
        if (/^video\//i.test(mime)) return 'video';
        if (/^image\//i.test(mime)) return 'image';
        if (/^audio\//i.test(mime)) return 'audio';
    }
    return null;
}

function extractContextInfo(m) {
    return (
        m?.extendedTextMessage?.contextInfo ||
        m?.imageMessage?.contextInfo ||
        m?.videoMessage?.contextInfo ||
        m?.audioMessage?.contextInfo ||
        m?.stickerMessage?.contextInfo ||
        m?.documentMessage?.contextInfo ||
        null
    );
}

export function extractMediaTargets(msg) {
    const current = unwrapMessage(msg?.message);
    const contextInfo = extractContextInfo(current);
    const quoted = unwrapMessage(contextInfo?.quotedMessage);

    const curKind = detectMediaKind(current);
    const qKind = detectMediaKind(quoted);
    const isVisual = (k) => k === 'image' || k === 'video' || k === 'sticker';

    const wrap = (kind, raw) => ({
        kind,
        isGif: Boolean(raw?.videoMessage?.gifPlayback),
        waMsg: { key: msg.key, message: raw },
    });

    if (isVisual(curKind) && qKind === 'audio') {
        return { visual: wrap(curKind, current), audio: wrap('audio', quoted) };
    }
    if (curKind === 'audio' && isVisual(qKind)) {
        return { visual: wrap(qKind, quoted), audio: wrap('audio', current) };
    }
    if (curKind === 'image' || curKind === 'video') {
        const target = wrap(curKind, current);
        return { visual: target, audio: curKind === 'video' ? target : null };
    }
    if (qKind === 'image' || qKind === 'video') {
        const target = wrap(qKind, quoted);
        return { visual: target, audio: qKind === 'video' ? target : null };
    }
    return { visual: null, audio: null };
}

export function formatLogLine(level, cmd, detail, date = new Date()) {
    const time = date.toTimeString().slice(0, 8);
    return `[${time}] ${level.padEnd(4)} ${cmd} | ${detail}`;
}

export function describeMediaTargets(visual, audio) {
    if (!visual) return 'none';
    if (visual.kind === 'video' && visual.isGif) return 'gif';
    if (audio && audio !== visual) return `${visual.kind}+audio`;
    return visual.kind;
}

async function handleStickerMessage(sock, msg, logger) {
    const startedAt = Date.now();
    const jid = msg.key.remoteJid;
    const rawText = extractMessageText(msg.message).trim();
    const cmd = rawText.split(/\s+/)[0].toLowerCase();
    const { mode } = parseStickerCommand(rawText);
    const { visual, audio } = extractMediaTargets(msg);
    const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
    const formatKb = (buf) => `${Math.max(1, Math.round(buf.length / 1024))} KB`;

    console.log(formatLogLine('REQ', cmd, `chat: ${jid} | media: ${describeMediaTargets(visual, audio)}`));

    if (!visual) {
        console.log(formatLogLine('SKIP', cmd, 'alasan: tidak ada media'));
        await sock.sendMessage(
            jid,
            {
                text:
                    'Cara pakai:\n' +
                    '- Kirim/balas gambar, GIF, atau video dengan .s atau .stiker\n' +
                    '- Untuk stiker bersuara: kirim/balas video bersuara atau gabungkan foto/stiker + balas audio/VN dengan .sa atau .stikersuara',
            },
            { quoted: msg },
        );
        return;
    }

    if (mode === 'audio' && !audio) {
        console.log(formatLogLine('SKIP', cmd, 'alasan: tidak ada audio/VN'));
        await sock.sendMessage(
            jid,
            {
                text: 'Untuk .sa / .stikersuara, kirim video bersuara atau balas pesan audio/VN sambil mengirim foto/video/stiker.',
            },
            { quoted: msg },
        );
        return;
    }

    const downloadOpts = { reuploadRequest: sock.updateMediaMessage, logger };
    const visualBuf = await downloadMediaMessage(visual.waMsg, 'buffer', {}, downloadOpts);
    const stickerBuf =
        visual.kind === 'video'
            ? await videoToWebp(visualBuf)
            : await imageToWebp(visualBuf);

    const shouldTryAudio =
        mode === 'audio' ||
        (audio !== null && !(visual.kind === 'video' && visual.isGif));

    if (shouldTryAudio && audio) {
        const audioSrcBuf =
            audio === visual
                ? visualBuf
                : await downloadMediaMessage(audio.waMsg, 'buffer', {}, downloadOpts);
        try {
            const opus = await extractAudioToOpus(audioSrcBuf);
            await sendAudioSticker(
                sock,
                jid,
                {
                    sticker: stickerBuf,
                    audio: opus.buffer,
                    seconds: opus.seconds,
                    waveform: opus.waveform,
                    isAnimated: isAnimatedWebp(stickerBuf),
                },
                msg,
            );
            console.log(
                formatLogLine(
                    'DONE',
                    cmd,
                    `hasil: sound sticker (${opus.seconds}s) | webp: ${formatKb(stickerBuf)} | waktu: ${elapsed()}`,
                ),
            );
            return;
        } catch (err) {
            if (err.message === 'NO_AUDIO_STREAM') {
                if (mode === 'audio') {
                    console.log(formatLogLine('SKIP', cmd, 'alasan: video tidak memiliki audio'));
                    await sock.sendMessage(
                        jid,
                        { text: 'Video tersebut tidak memiliki audio. Gunakan video bersuara atau balas audio/VN.' },
                        { quoted: msg },
                    );
                    return;
                }
                // Auto mode (.s / .stiker) on muted video: fall through to standard animated sticker
            } else {
                throw err;
            }
        }
    }

    await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
    const resultType = isAnimatedWebp(stickerBuf) ? 'stiker animasi' : 'stiker statis';
    console.log(
        formatLogLine('DONE', cmd, `hasil: ${resultType} | webp: ${formatKb(stickerBuf)} | waktu: ${elapsed()}`),
    );
}

/**
 * Work around Baileys 7.0.0-rc14 only sending a single `offline_batch` (count=100) on `offline_preview`.
 * When >100 offline stanzas are queued, WhatsApp stalls live message delivery until remaining batches are pulled.
 */
// ponytail: Baileys 7.0.0-rc14 only pulls one offline_batch(100); remove when upstream implements multi-batch offline drain
export function attachOfflineBatchDrain(
    sock,
    { batchSize = 200, debounceMs = 1500, maxPulls = 50, debug = false, log = console.log } = {},
) {
    let active = false;
    let pulls = 0;
    let timer = null;

    const clearTimer = () => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    };

    const scheduleNextBatch = () => {
        if (!active || pulls >= maxPulls) return;
        clearTimer();
        timer = setTimeout(async () => {
            timer = null;
            if (!active || pulls >= maxPulls) return;
            pulls += 1;
            try {
                if (debug) {
                    log(formatLogLine('DBG', 'offline', `meminta batch offline lanjutan #${pulls} (count=${batchSize})`));
                }
                await sock.sendNode({
                    tag: 'ib',
                    attrs: {},
                    content: [{ tag: 'offline_batch', attrs: { count: String(batchSize) } }],
                });
            } catch {
                active = false;
            }
        }, debounceMs);
    };

    const onOfflinePreview = (node) => {
        active = true;
        pulls = 0;
        const preview = Array.isArray(node?.content) ? node.content[0]?.attrs : null;
        if (debug && preview) {
            log(formatLogLine('DBG', 'offline', `preview: ${JSON.stringify(preview)}`));
        }
        scheduleNextBatch();
    };

    const onOfflineDone = () => {
        active = false;
        clearTimer();
    };

    const onOfflineStanza = (node) => {
        if (active && node?.attrs?.offline) {
            scheduleNextBatch();
        }
    };

    sock.ws.on('CB:ib,,offline_preview', onOfflinePreview);
    sock.ws.on('CB:ib,,offline', onOfflineDone);
    for (const evt of ['CB:message', 'CB:receipt', 'CB:notification', 'CB:call']) {
        sock.ws.on(evt, onOfflineStanza);
    }

    return () => {
        active = false;
        clearTimer();
    };
}

export async function startBot(
    authDir = path.join(__dirname, 'auth_info'),
    { debug = process.argv.includes('--debug') } = {},
) {
    const logger = pino({ level: debug ? 'warn' : 'silent' });
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    if (debug) {
        console.log(formatLogLine('DBG', 'init', `baileys version: ${version.join('.')} | authDir: ${authDir}`));
    }

    const sock = makeWASocket({
        version,
        auth: state,
        logger,
        printQRInTerminal: false,
        syncFullHistory: false,
    });

    const stopOfflineDrain = attachOfflineBatchDrain(sock, { debug });

    if (debug) {
        sock.ws.on('CB:message', (node) => {
            const a = node?.attrs || {};
            console.log(
                formatLogLine(
                    'DBG',
                    'stanza',
                    `id=${a.id || '-'} from=${a.from || '-'} to=${a.recipient || '-'} part=${a.participant || '-'} type=${a.type || '-'} cat=${a.category || '-'} offline=${Boolean(a.offline)}`,
                ),
            );
        });
    }

    const processedIds = new Set();
    let shuttingDown = false;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr, receivedPendingNotifications }) => {
        if (debug && (connection || receivedPendingNotifications !== undefined)) {
            console.log(
                formatLogLine(
                    'DBG',
                    'conn',
                    `state=${connection ?? '-'} pendingDone=${receivedPendingNotifications ?? '-'}`,
                ),
            );
        }
        if (qr) {
            console.log('Scan QR code di bawah dengan WhatsApp (Perangkat Tertaut):');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'open') {
            console.log('Bot stiker WhatsApp (Baileys) siap! Gunakan .s / .stiker atau .sa / .stikersuara.');
        } else if (connection === 'close' && !shuttingDown) {
            stopOfflineDrain();
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            if (statusCode === DisconnectReason.loggedOut) {
                console.log('Sesi WhatsApp logout. Hapus folder auth_info/ lalu jalankan ulang bot untuk scan QR baru.');
            } else {
                console.log(`Koneksi terputus (code: ${statusCode ?? 'unknown'}), mencoba menghubungkan ulang...`);
                setTimeout(() => {
                    startBot(authDir, { debug }).catch((err) => {
                        console.error('Gagal reconnect:', err);
                    });
                }, 3000);
            }
        }

        if (receivedPendingNotifications === true) {
            console.log('Sinkronisasi pesan tertunda selesai.');
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (debug) {
            for (const m of messages) {
                const rawKeys = Object.keys(m?.message || {}).join(',') || 'empty';
                const unwrapped = unwrapMessage(m?.message);
                const unwrappedKeys = Object.keys(unwrapped || {}).join(',') || 'empty';
                const textPreview = extractMessageText(m?.message).slice(0, 40).replace(/\s+/g, ' ');
                console.log(
                    formatLogLine(
                        'DBG',
                        'upsert',
                        `type=${type} fromMe=${Boolean(m?.key?.fromMe)} chat=${m?.key?.remoteJid || '-'} raw=[${rawKeys}] inner=[${unwrappedKeys}] text="${textPreview}" stub=${m?.messageStubType ?? 'none'}`,
                    ),
                );
            }
        }
        if (type !== 'notify' && type !== 'append') return;

        const nowSec = Math.floor(Date.now() / 1000);
        for (const msg of messages) {
            const msgId = msg?.key?.id;
            if (msgId && processedIds.has(msgId)) continue;
            if (type === 'append') {
                const msgTs = Number(msg?.messageTimestamp || 0);
                if (!msgTs || nowSec - msgTs > 60) continue;
            }
            if (msg?.key?.fromMe && !msg.message && msg.messageStubType) {
                console.warn(
                    formatLogLine(
                        'WARN',
                        'sync',
                        `pesan fromMe gagal didekripsi (stubType: ${msg.messageStubType})`,
                    ),
                );
                continue;
            }
            if (!shouldHandleMessage(msg)) continue;

            if (msgId) {
                processedIds.add(msgId);
                if (processedIds.size > 500) {
                    processedIds.delete(processedIds.values().next().value);
                }
            }

            try {
                await handleStickerMessage(sock, msg, logger);
            } catch (err) {
                const cmd = extractMessageText(msg.message).trim().split(/\s+/)[0]?.toLowerCase() || '.s';
                console.error(formatLogLine('FAIL', cmd, `error: ${err?.message || err}`));
                await sock
                    .sendMessage(
                        msg.key.remoteJid,
                        { text: 'Maaf, terjadi kesalahan saat memproses stiker.' },
                        { quoted: msg },
                    )
                    .catch(() => {});
            }
        }
    });

    process.once('SIGINT', () => {
        shuttingDown = true;
        stopOfflineDrain();
        console.log('\nMenutup bot...');
        sock.end();
        process.exit(0);
    });

    return sock;
}

const isMain =
    Boolean(process.argv[1]) &&
    path.resolve(process.argv[1]) === __filename;

if (isMain) {
    startBot().catch((err) => {
        console.error('Gagal menjalankan bot:', err);
        process.exit(1);
    });
}
