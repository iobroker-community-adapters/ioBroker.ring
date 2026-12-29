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
import { IntercomAudioSender } from './intercom-audio-sender';

/** How long Ring may take to answer the call */
const ANSWER_TIMEOUT_MS = 20_000;
/** How long to wait for the first audio packet of the intercom, i.e. for an established media connection */
const MEDIA_TIMEOUT_MS = 5_000;
/** Upper limit for one call, so that a script which never hangs up cannot keep the line (and the battery) busy */
const MAX_CALL_MS = 180_000;
/** Silence after connecting and before hanging up: the speaker needs a moment to open, and the end must not be cut off */
const PADDING_MS = 1_000;

type Outcome<T> = { type: 'value'; value: T } | { type: 'ended' } | { type: 'timeout' };

interface Call {
    session: StreamingSession;
    sender: IntercomAudioSender;
}

/** Calls a Ring Intercom and plays audio files from the ioBroker file storage at the door station */
export class IntercomAudioPlayer {
    private readonly _adapter: RingAdapter;
    private readonly _apiClient: RingApiClient;
    private readonly _shortId: string;
    /** Called when a call that was opened with openCall() is over; the reason is empty after hangUp() */
    private readonly _onCallClosed: (reason: string) => void;
    /** The current call, also while it is still being established */
    private _call: Promise<Call> | null = null;
    private _session: StreamingSession | null = null;
    private _keepOpen = false;
    private _playing = false;
    private _endReason = '';
    /** The call is established and has not ended yet */
    private _established = false;
    /** Lets play() notice a hangUp() at a time when there is no call yet */
    private _hangUpCount = 0;

    public constructor(
        adapter: RingAdapter,
        apiClient: RingApiClient,
        shortId: string,
        onCallClosed: (reason: string) => void,
    ) {
        this._adapter = adapter;
        this._apiClient = apiClient;
        this._shortId = shortId;
        this._onCallClosed = onCallClosed;
    }

    public get isPlaying(): boolean {
        return this._playing;
    }

    /** If the line opened with openCall() can be used (still) */
    public get isCallOpen(): boolean {
        return this._keepOpen && this._established;
    }

    /**
     * Opens the line and keeps it open until hangUp(). Resolves when something can be played.
     *
     * @param intercom the intercom to call
     */
    public async openCall(intercom: RingIntercom): Promise<void> {
        this._keepOpen = true;
        try {
            await this.connect(intercom);
        } catch (e) {
            this._keepOpen = false;
            throw e;
        }
    }

    /** Ends the call, and with it a running announcement */
    public hangUp(): void {
        this._hangUpCount++;
        this._endReason = 'Stopped';
        this._keepOpen = false;
        this._session?.stop();
    }

    /**
     * Plays the file in the open call. Without one it calls the intercom, plays the file and hangs up.
     * Rejects with the reason if that did not work.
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
        const hangUpCount: number = this._hangUpCount;
        let tempPath = '';
        try {
            tempPath = await this.copyToTemp(file);
            if (hangUpCount !== this._hangUpCount) {
                throw new Error('Stopped');
            }
            const call: Call = await this.connect(intercom);
            const sent: Outcome<void> = await this.waitFor(
                call.session,
                call.sender.sendFile(tempPath, volume),
                MAX_CALL_MS,
            );
            if (sent.type !== 'value') {
                throw new Error(this._endReason || 'Ring ended the call during the announcement');
            }
            if (!this._keepOpen) {
                await this._adapter.delay(PADDING_MS);
            }
        } finally {
            if (!this._keepOpen) {
                this._session?.stop();
            }
            this._playing = false;
            if (tempPath) {
                await fs.promises.rm(tempPath, { force: true }).catch((): void => undefined);
            }
        }
    }

    /** Returns the current call or starts one */
    private connect(intercom: RingIntercom): Promise<Call> {
        this._call ??= this.startCall(intercom).catch((e: any): never => {
            this._call = null;
            throw e;
        });
        return this._call;
    }

    private async startCall(intercom: RingIntercom): Promise<Call> {
        this._endReason = '';
        const session: StreamingSession = await this._apiClient.startIntercomCall(intercom);
        this._session = session;
        let sender: IntercomAudioSender | undefined;
        try {
            if (this._endReason) {
                throw new Error(this._endReason);
            }
            // The intercom starts in "stealth mode" with a closed speech path until it is told otherwise
            session.activateCameraSpeaker();

            const answered: Outcome<boolean> = await this.waitFor(session, session.isUsingOpus, ANSWER_TIMEOUT_MS);
            if (answered.type !== 'value') {
                throw new Error(this._endReason || `Ring did not answer the call (${answered.type})`);
            }
            const media: Outcome<unknown> = await this.waitFor(
                session,
                rxjs.firstValueFrom(session.onAudioRtp, { defaultValue: null }),
                MEDIA_TIMEOUT_MS,
            );
            if (media.type === 'timeout') {
                this._adapter.log.warn(
                    `Intercom ${this._shortId}: no audio received from the intercom yet, trying to play anyway`,
                );
            }
            sender = new IntercomAudioSender(this._adapter, session, answered.value);
            const opened: Outcome<void> = await this.waitFor(session, this._adapter.delay(PADDING_MS), MAX_CALL_MS);
            if (media.type === 'ended' || opened.type === 'ended') {
                throw new Error(this._endReason || 'Ring ended the call before it was established');
            }
        } catch (e) {
            sender?.stop();
            session.stop();
            this._session = null;
            throw e;
        }
        this.watchCall(session, sender);
        return { session, sender };
    }

    /** Cleans up when the call is over, no matter who ended it */
    private watchCall(session: StreamingSession, sender: IntercomAudioSender): void {
        this._established = true;
        const timer: ioBroker.Timeout | undefined = this._adapter.setTimeout((): void => {
            this._endReason = `The call was ended after ${MAX_CALL_MS / 1000} seconds`;
            session.stop();
        }, MAX_CALL_MS);
        session.onCallEnded.pipe(rxjs.take(1)).subscribe((): void => {
            this._adapter.clearTimeout(timer);
            sender.stop();
            this._established = false;
            this._session = null;
            this._call = null;
            if (this._keepOpen) {
                this._keepOpen = false;
                this._onCallClosed(this._endReason || 'Ring ended the call');
            } else if (this._endReason === 'Stopped') {
                this._onCallClosed('');
            }
        });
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
