import type { StreamingSession } from 'ring-client-api/streaming/streaming-session' with {
    'resolution-mode': 'import',
};
import { type ChildProcess, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import { once } from 'node:events';
import pathToFfmpeg from 'ffmpeg-static';

import type { RingAdapter } from '../../main';

const FRAME_MS = 20;
const RTP_HEADER_LENGTH = 12;
/** An opus frame of 20 ms silence */
const OPUS_SILENCE: Buffer = Buffer.from([0xf8, 0xff, 0xfe]);
/** 20 ms silence in G.711 µ-law, 8 kHz */
const PCMU_SILENCE: Buffer = Buffer.alloc(160, 0xff);

/**
 * Sends one uninterrupted audio stream into a call: the files one after the other, and silence in between.
 *
 * StreamingSession.transcodeReturnAudio() cannot be used for that, because it hangs up when the file has ended.
 */
export class IntercomAudioSender {
    private readonly _adapter: RingAdapter;
    private readonly _session: StreamingSession;
    private readonly _opus: boolean;
    private readonly _silenceTimer: ioBroker.Interval | undefined;
    private _ffmpeg: ChildProcess | null = null;
    private _fileIsSending = false;
    private _nextSilenceAt: number = Date.now();
    private _sequenceNumber = 0;
    private _timestamp = 0;
    private _stopped = false;

    public constructor(adapter: RingAdapter, session: StreamingSession, opus: boolean) {
        this._adapter = adapter;
        this._session = session;
        this._opus = opus;
        this._silenceTimer = adapter.setInterval(() => this.sendSilence(), FRAME_MS);
    }

    public stop(): void {
        this._stopped = true;
        this._adapter.clearInterval(this._silenceTimer);
        this._ffmpeg?.kill('SIGKILL');
    }

    /**
     * Resolves when the file has been sent, rejects if ffmpeg could not read it.
     *
     * @param filePath file on the local disk
     * @param volume in percent, 100 = as recorded
     */
    public async sendFile(filePath: string, volume: number): Promise<void> {
        const socket: dgram.Socket = dgram.createSocket('udp4');
        try {
            socket.on('message', (packet: Buffer): void => {
                const payloadType: number = packet[1] & 0x7f;
                if (packet.length <= RTP_HEADER_LENGTH || (payloadType >= 72 && payloadType <= 76)) {
                    return; // RTCP
                }
                this._fileIsSending = true;
                this.sendPayload(packet.subarray(RTP_HEADER_LENGTH));
            });
            socket.bind(0, '127.0.0.1');
            await once(socket, 'listening');
            await this.runFfmpeg(filePath, volume, socket.address().port);
            // The last packets may still be on their way through the socket
            await this._adapter.delay(FRAME_MS * 2);
        } finally {
            socket.close();
            this._nextSilenceAt = Date.now();
            this._fileIsSending = false;
        }
    }

    private async runFfmpeg(filePath: string, volume: number, port: number): Promise<void> {
        if (!pathToFfmpeg) {
            throw new Error('ffmpeg is not available on this system');
        }
        if (this._stopped) {
            return;
        }
        const sampleRate: number = this._opus ? 48000 : 8000;
        const filters: string[] = [
            `volume=${volume / 100}`,
            'alimiter=limit=0.9:level=false', // no clipping if the volume is raised
            `aresample=${sampleRate}`,
            // One packet every 20 ms. Without this the packets leave in irregular bursts, because the frames of
            // e.g. an mp3 file have another length
            `asetnsamples=n=${(sampleRate * FRAME_MS) / 1000}`,
            'arealtime',
        ];
        const ffmpeg: ChildProcess = spawn(
            pathToFfmpeg,
            [
                ...['-hide_banner', '-loglevel', 'error', '-nostdin'],
                ...['-protocol_whitelist', 'file', '-i', filePath],
                '-vn', // the cover picture of an mp3 file would be a second stream, which RTP cannot carry
                ...['-af', filters.join(',')],
                ...(this._opus ? ['-acodec', 'libopus', '-ac', '2'] : ['-acodec', 'pcm_mulaw', '-ac', '1']),
                ...['-ar', `${sampleRate}`, '-f', 'rtp', `rtp://127.0.0.1:${port}?rtcpport=${port}`],
            ],
            { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
        );
        this._ffmpeg = ffmpeg;
        let output = '';
        ffmpeg.stderr?.on('data', (data: Buffer): void => {
            output = `${output}${data.toString()}`.slice(-2000);
        });
        try {
            const [code]: number[] = await once(ffmpeg, 'close'); // rejects on "error", e.g. if it cannot be started
            if (code !== 0 && !this._stopped) {
                throw new Error(
                    `ffmpeg could not play the file: ${output.trim().split('\n').pop() || `exit code ${code}`}`,
                );
            }
        } finally {
            this._ffmpeg = null;
        }
    }

    private sendSilence(): void {
        if (this._fileIsSending) {
            return;
        }
        const now: number = Date.now();
        if (now - this._nextSilenceAt > 1000) {
            this._nextSilenceAt = now; // the process was blocked, do not send a burst to catch up
        }
        while (this._nextSilenceAt <= now) {
            this.sendPayload(this._opus ? OPUS_SILENCE : PCMU_SILENCE);
            this._nextSilenceAt += FRAME_MS;
        }
    }

    /** Every ffmpeg process counts from its own random start, so number the packets here */
    private sendPayload(payload: Buffer): void {
        if (this._stopped) {
            return;
        }
        const packet: Buffer = Buffer.alloc(RTP_HEADER_LENGTH + payload.length);
        packet[0] = 0x80;
        packet[1] = this._opus ? 96 : 0; // replaced by the negotiated type when sending
        packet.writeUInt16BE(this._sequenceNumber, 2);
        packet.writeUInt32BE(this._timestamp, 4);
        packet.writeUInt32BE(1, 8);
        payload.copy(packet, RTP_HEADER_LENGTH);
        this._sequenceNumber = (this._sequenceNumber + 1) & 0xffff;
        this._timestamp = (this._timestamp + (this._opus ? (48000 * FRAME_MS) / 1000 : payload.length)) >>> 0;
        // The track accepts serialized packets as well, which saves a direct dependency on werift
        this._session.sendAudioPacket(packet as unknown as Parameters<StreamingSession['sendAudioPacket']>[0]);
    }
}
