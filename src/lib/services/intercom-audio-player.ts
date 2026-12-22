import type { RingIntercom } from 'ring-client-api' with { 'resolution-mode': 'import' };
import type { StreamingSession } from 'ring-client-api/streaming/streaming-session' with {
    'resolution-mode': 'import',
};
import fs from 'node:fs';
import path from 'node:path';
import * as rxjs from 'rxjs';

import type { RingAdapter } from '../../main';
import type { RingApiClient } from '../ringApiClient';
import { FileService } from './file-service';

/** How long Ring may take to answer the call */
const ANSWER_TIMEOUT_MS = 20_000;
/** How long to wait for the first audio packet of the intercom, i.e. for an established media connection */
const MEDIA_TIMEOUT_MS = 5_000;
/** Upper limit for one announcement, so that a wrong file cannot keep the line (and the battery) busy */
const MAX_PLAY_MS = 120_000;
/** Silence before and after the file: the speaker needs a moment to open, and the end must not be cut off */
const PADDING_MS = 1_000;

type Outcome<T> = { type: 'value'; value: T } | { type: 'ended' } | { type: 'timeout' };

/** Plays audio files from the ioBroker file storage at the door station of a Ring Intercom */
export class IntercomAudioPlayer {
    private readonly _adapter: RingAdapter;
    private readonly _apiClient: RingApiClient;
    private readonly _shortId: string;
    private _session: StreamingSession | null = null;
    private _playing = false;
    private _stopped = false;

    public constructor(adapter: RingAdapter, apiClient: RingApiClient, shortId: string) {
        this._adapter = adapter;
        this._apiClient = apiClient;
        this._shortId = shortId;
    }

    public get isPlaying(): boolean {
        return this._playing;
    }

    /** Ends a running announcement */
    public stop(): void {
        this._stopped = true;
        this._session?.stop();
    }

    /**
     * Calls the intercom, plays the file and hangs up. Rejects with the reason if that did not work.
     *
     * @param intercom the intercom to call
     * @param file path in the ioBroker file storage, e.g. "0_userdata.0/announcement.mp3"
     * @param volume in percent, 100 = as recorded
     */
    public async play(intercom: RingIntercom, file: string, volume: number = 100): Promise<void> {
        if (this._playing) {
            throw new Error('Another announcement is still being played');
        }
        this._playing = true;
        this._stopped = false;
        let tempPath = '';
        try {
            tempPath = await this.copyToTemp(file);
            const session: StreamingSession = await this._apiClient.startIntercomCall(intercom);
            this._session = session;
            if (this._stopped) {
                throw new Error('Stopped');
            }
            await this.playInSession(session, tempPath, volume);
        } finally {
            this._session?.stop();
            this._session = null;
            this._playing = false;
            if (tempPath) {
                await fs.promises.rm(tempPath, { force: true }).catch((): void => undefined);
            }
        }
    }

    private async playInSession(session: StreamingSession, filePath: string, volume: number): Promise<void> {
        // The intercom starts in "stealth mode" with a closed speech path until it is told otherwise
        session.activateCameraSpeaker();

        const answered: Outcome<boolean> = await this.waitFor(session, session.isUsingOpus, ANSWER_TIMEOUT_MS);
        if (answered.type !== 'value') {
            throw new Error(`Ring did not answer the call (${answered.type})`);
        }

        const media: Outcome<unknown> = await this.waitFor(
            session,
            rxjs.firstValueFrom(session.onAudioRtp, { defaultValue: null }),
            MEDIA_TIMEOUT_MS,
        );
        if (media.type === 'ended') {
            throw new Error('Ring ended the call before the announcement started');
        }
        if (media.type === 'timeout') {
            this._adapter.log.warn(
                `Intercom ${this._shortId}: no audio received from the intercom yet, trying to play the file anyway`,
            );
        }

        const startedAt: number = Date.now();
        // The session ends itself as soon as ffmpeg has finished
        await session.transcodeReturnAudio({
            input: [
                filePath,
                '-vn', // cover pictures of mp3 files would be a second stream, which RTP cannot carry
                '-af',
                [
                    `volume=${volume / 100}`,
                    'alimiter=limit=0.9:level=false', // no clipping if the volume is raised
                    `adelay=${PADDING_MS}:all=1`,
                    `apad=pad_dur=${PADDING_MS}ms`,
                    // One opus packet every 20 ms. Without this the packets leave in irregular bursts, because
                    // the frames of e.g. an mp3 file have another length
                    'aresample=48000',
                    'asetnsamples=n=960',
                    // "-re" only throttles reading the file, but the padding has to be sent in real time too
                    'arealtime',
                ].join(','),
            ],
        });
        const finished: Outcome<never> = await this.waitFor(session, new Promise<never>(() => {}), MAX_PLAY_MS);
        if (this._stopped) {
            throw new Error('Stopped');
        }
        if (finished.type === 'timeout') {
            throw new Error(`Announcement was cut off after ${MAX_PLAY_MS / 1000} seconds`);
        }
        if (Date.now() - startedAt < PADDING_MS) {
            throw new Error('Playback ended immediately, is this a valid audio file?');
        }
    }

    /** Waits for the promise, but not longer than the call lasts or the timeout allows */
    private async waitFor<T>(session: StreamingSession, promise: Promise<T>, timeoutMs: number): Promise<Outcome<T>> {
        let timer: ioBroker.Timeout | undefined;
        try {
            return await Promise.race([
                promise.then((value: T): Outcome<T> => ({ type: 'value', value })),
                rxjs.firstValueFrom(session.onCallEnded).then((): Outcome<T> => ({ type: 'ended' })),
                new Promise<Outcome<T>>(resolve => {
                    timer = this._adapter.setTimeout(() => resolve({ type: 'timeout' }), timeoutMs);
                }),
            ]);
        } finally {
            this._adapter.clearTimeout(timer);
        }
    }

    /** ffmpeg needs a real file, but the ioBroker file storage may be a Redis */
    private async copyToTemp(file: string): Promise<string> {
        const [storage, ...rest]: string[] = file.trim().replace(/^\/+/, '').split('/');
        const name: string = rest.join('/');
        if (!storage || !name) {
            throw new Error(`"${file}" is not a file in the ioBroker storage, expected e.g. "0_userdata.0/hello.mp3"`);
        }
        const content = await this._adapter.readFileAsync(storage, name);
        const tempPath: string = path.join(
            await FileService.getTempDir(this._adapter),
            `temp_${this._shortId}_announcement${path.extname(name).replace(/[^.\w]/g, '')}`,
        );
        await fs.promises.writeFile(tempPath, content.file);
        return tempPath;
    }
}
