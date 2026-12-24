import type { IntercomHandsetData, RingIntercom } from 'ring-client-api' with { 'resolution-mode': 'import' };
import util from 'node:util';

import { OwnRingDevice } from './ownRingDevice';
import type { OwnRingLocation } from './ownRingLocation';
import type { RingAdapter } from '../main';
import type { RingApiClient } from './ringApiClient';
import { EventBlocker } from './services/event-blocker';
import { IntercomAudioPlayer } from './services/intercom-audio-player';
import {
    CHANNEL_NAME_AUDIO,
    CHANNEL_NAME_EVENTS,
    CHANNEL_NAME_INFO,
    COMMON_DEBUG_REQUEST,
    COMMON_EVENTS_INTERCOM_DING,
    COMMON_INFO_DESCRIPTION,
    COMMON_INFO_ID,
    COMMON_INFO_KIND,
    COMMON_INFO_BATTERY_PERCENTAGE,
    COMMON_INFO_BATTERY_PERCENTAGE_CATEGORY,
    COMMON_INFO_FIRMWARE,
    COMMON_INTERCOM_AUDIO_CALL,
    COMMON_INTERCOM_AUDIO_DEFAULT_FILE,
    COMMON_INTERCOM_AUDIO_ERROR,
    COMMON_INTERCOM_AUDIO_FILE,
    COMMON_INTERCOM_AUDIO_PLAY,
    COMMON_INTERCOM_AUDIO_PLAYING,
    COMMON_INTERCOM_AUDIO_VOLUME,
    COMMON_INTERCOM_UNLOCK_REQUEST,
    STATE_ID_DEBUG_REQUEST,
    STATE_ID_INTERCOM_AUDIO_CALL,
    STATE_ID_INTERCOM_AUDIO_DEFAULT_FILE,
    STATE_ID_INTERCOM_AUDIO_FILE,
    STATE_ID_INTERCOM_AUDIO_PLAY,
    STATE_ID_INTERCOM_AUDIO_VOLUME,
    STATE_ID_INTERCOM_UNLOCK,
} from './constants';

const DEFAULT_AUDIO_VOLUME = 100;
const MAX_AUDIO_VOLUME = 200;

export class OwnRingIntercom extends OwnRingDevice {
    private readonly infoChannelId: string;
    private readonly eventsChannelId: string;
    private readonly audioChannelId: string;
    private readonly _audioPlayer: IntercomAudioPlayer;
    private _audioFile = '';
    private _audioVolume = DEFAULT_AUDIO_VOLUME;
    private _ringIntercom: RingIntercom;
    private _dingEventBlocker: EventBlocker;

    public constructor(
        ringDevice: RingIntercom,
        location: OwnRingLocation,
        adapter: RingAdapter,
        apiClient: RingApiClient,
    ) {
        super(
            location,
            adapter,
            apiClient,
            OwnRingDevice.evaluateKind(ringDevice.deviceType, adapter, ringDevice),
            `${ringDevice.id}`,
            ringDevice.data.description,
        );
        // Initialize event blocker to manage ding events
        this._dingEventBlocker = new EventBlocker(
            this._adapter,
            this._adapter.config.ignore_events_Doorbell,
            this._adapter.config.keep_ignoring_if_retriggered,
        );
        this._ringIntercom = ringDevice;
        this.infoChannelId = `${this.fullId}.${CHANNEL_NAME_INFO}`;
        this.eventsChannelId = `${this.fullId}.${CHANNEL_NAME_EVENTS}`;
        this.audioChannelId = `${this.fullId}.${CHANNEL_NAME_AUDIO}`;
        this._audioPlayer = new IntercomAudioPlayer(this._adapter, apiClient, this.shortId, (reason: string): void => {
            this.onCallClosed(reason).catch(e => this._adapter.log.error(e));
        });

        // Create the device object tree in ioBroker
        this.recreateDeviceObjectTree().catch(e => this._adapter.log.error(e));
        // Subscribe to events from the intercom
        this.subscribeToEvents().catch(e => this._adapter.log.error(e));

        // Subscribe to data changes from the intercom
        this._ringIntercom.onData.subscribe({
            next: (data: IntercomHandsetData): void => {
                this.update(data).catch(e =>
                    this._adapter.log.error(`Failed to update device info for ${this.shortId}: ${e}`),
                );
            },
            error: (err: Error): void => {
                this.catcher(`Data Observer received error`, err);
            },
        });

        // Subscribe to battery level changes
        this._ringIntercom.onBatteryLevel.subscribe({
            next: (): void => {
                this.updateBatteryInfo().catch(e =>
                    this._adapter.log.error(`Failed to update battery info for ${this.shortId}: ${e}`),
                );
            },
            error: (err: Error): void => {
                this.catcher(`Battery Level Observer received error`, err);
            },
        });
    }

    public get isOffline(): boolean {
        return this._ringIntercom.isOffline;
    }

    public get model(): string {
        return 'Intercom';
    }

    public get batteryLevel(): number | null {
        return this._ringIntercom.batteryLevel;
    }

    /** Opens the door; resolves to false if Ring refused it (the reason is logged) */
    public async unlock(): Promise<boolean> {
        this.info(`Unlock door request for ${this.shortId}.`);
        try {
            await this._ringIntercom.unlock();
            return true;
        } catch (reason: any) {
            this.catcher("Couldn't unlock door.", reason);
            return false;
        }
    }

    /** Plays a file of the ioBroker storage at the door; resolves to false if that failed (the reason is logged) */
    public async playAudio(file: string): Promise<boolean> {
        if (this._audioPlayer.isPlaying) {
            this.warn(`Ignoring announcement "${file}", another one is still being played.`);
            return false;
        }
        this.info(`Playing "${file}" at the door.`);
        await this._adapter.upsertState(`${this.audioChannelId}.playing`, COMMON_INTERCOM_AUDIO_PLAYING, true);
        let error = '';
        try {
            if (!file) {
                throw new Error(`No file configured in ${this.audioChannelId}.${STATE_ID_INTERCOM_AUDIO_DEFAULT_FILE}`);
            }
            await this._audioPlayer.play(this._ringIntercom, file, this._audioVolume);
            this.debug(`Finished playing "${file}".`);
        } catch (e: any) {
            error = e?.message ?? `${e}`;
            this.warn(`Couldn't play "${file}": ${error}`);
        }
        await this._adapter.upsertState(`${this.audioChannelId}.last_error`, COMMON_INTERCOM_AUDIO_ERROR, error);
        await this._adapter.upsertState(`${this.audioChannelId}.playing`, COMMON_INTERCOM_AUDIO_PLAYING, false);
        return error === '';
    }

    public stopAudio(): void {
        this._audioPlayer.hangUp();
    }

    /** Opens the line for several announcements; resolves to false if that failed (the reason is logged) */
    public async openCall(): Promise<boolean> {
        this.info('Calling the intercom.');
        try {
            await this._audioPlayer.openCall(this._ringIntercom);
        } catch (e: any) {
            await this.onCallClosed(e?.message ?? `${e}`);
            return false;
        }
        await this._adapter.upsertState(`${this.audioChannelId}.last_error`, COMMON_INTERCOM_AUDIO_ERROR, '');
        if (!this._audioPlayer.isCallOpen) {
            return false; // ended in the meantime, "call" is already set to false
        }
        await this.setCallState(true);
        return true;
    }

    private async onCallClosed(reason: string): Promise<void> {
        if (reason && reason !== 'Stopped') {
            this.warn(`Call ended: ${reason}`);
            await this._adapter.upsertState(`${this.audioChannelId}.last_error`, COMMON_INTERCOM_AUDIO_ERROR, reason);
        }
        await this.setCallState(false);
    }

    private async setCallState(open: boolean): Promise<void> {
        const id = `${this.audioChannelId}.${STATE_ID_INTERCOM_AUDIO_CALL}`;
        await this._adapter.upsertState(id, COMMON_INTERCOM_AUDIO_CALL, open, true, true);
    }

    public async processUserInput(channelID: string, stateID: string, state: ioBroker.State): Promise<void> {
        switch (channelID) {
            case '': {
                const targetBoolVal: boolean = state.val as boolean;
                switch (stateID) {
                    case STATE_ID_DEBUG_REQUEST:
                        if (targetBoolVal) {
                            this.info(
                                `Device Debug Data for ${this.shortId}: ${util.inspect(this._ringIntercom, false, 1)}`,
                            );
                            await this._adapter.upsertState(
                                `${this.fullId}.${STATE_ID_DEBUG_REQUEST}`,
                                COMMON_DEBUG_REQUEST,
                                false,
                            );
                        }
                        break;
                    case STATE_ID_INTERCOM_UNLOCK:
                        if (targetBoolVal) {
                            void this.unlock();
                            await this._adapter.upsertState(
                                `${this.fullId}.${STATE_ID_INTERCOM_UNLOCK}`,
                                COMMON_INTERCOM_UNLOCK_REQUEST,
                                false,
                            );
                        }
                        break;
                    default:
                        this.error(`Unknown State/Switch with channel "${channelID}" and state "${stateID}"`);
                }
                return;
            }
            case CHANNEL_NAME_AUDIO: {
                await this.processAudioInput(stateID, state.val);
                return;
            }
            default:
                this.error(`Unknown State/Switch with channel "${channelID}" and state "${stateID}"`);
        }
    }

    private async processAudioInput(stateID: string, value: ioBroker.StateValue): Promise<void> {
        const id = `${this.audioChannelId}.${stateID}`;
        // The last parameter of upsertState() forces writing a value which is already cached
        switch (stateID) {
            case STATE_ID_INTERCOM_AUDIO_FILE: {
                const file: string = `${value ?? ''}`.trim();
                if (file) {
                    void this.playAudio(file);
                }
                await this._adapter.upsertState(id, COMMON_INTERCOM_AUDIO_FILE, '', true, true);
                break;
            }
            case STATE_ID_INTERCOM_AUDIO_PLAY:
                if (value) {
                    void this.playAudio(this._audioFile);
                }
                await this._adapter.upsertState(id, COMMON_INTERCOM_AUDIO_PLAY, false, true, true);
                break;
            case STATE_ID_INTERCOM_AUDIO_CALL:
                if (value) {
                    void this.openCall();
                } else {
                    this._audioPlayer.hangUp();
                    await this.setCallState(false);
                }
                break;
            case STATE_ID_INTERCOM_AUDIO_DEFAULT_FILE:
                this._audioFile = `${value ?? ''}`.trim();
                await this._adapter.upsertState(id, COMMON_INTERCOM_AUDIO_DEFAULT_FILE, this._audioFile, true, true);
                break;
            case STATE_ID_INTERCOM_AUDIO_VOLUME:
                this._audioVolume = OwnRingIntercom.toVolume(value);
                await this._adapter.upsertState(id, COMMON_INTERCOM_AUDIO_VOLUME, this._audioVolume, true, true);
                break;
            default:
                this.error(`Unknown State/Switch with channel "${CHANNEL_NAME_AUDIO}" and state "${stateID}"`);
        }
    }

    private static toVolume(value: ioBroker.StateValue | undefined): number {
        const volume: number = value === null || value === undefined || value === '' ? NaN : Number(value);
        return Number.isFinite(volume) ? Math.min(Math.max(volume, 0), MAX_AUDIO_VOLUME) : DEFAULT_AUDIO_VOLUME;
    }

    public updateByDevice(intercom: RingIntercom): void {
        this._ringIntercom = intercom;
        this.subscribeToEvents().catch(e => this._adapter.log.error(e));
        this.update(intercom.data).catch(e =>
            this._adapter.log.error(`Failed to update device info for ${this.shortId}: ${e}`),
        );
    }

    protected async recreateDeviceObjectTree(): Promise<void> {
        this.silly(`Recreate DeviceObjectTree`);

        // Ersetzen von createDevice durch setObjectNotExistsAsync
        await this._adapter.setObjectNotExistsAsync(this.fullId, {
            type: 'device',
            common: {
                name: `Device ${this.shortId} ("${this._ringIntercom.data.description}")`,
            },
            native: {},
        });

        // Ersetzen von createChannel durch setObjectNotExistsAsync
        await this._adapter.setObjectNotExistsAsync(`${this.fullId}.${CHANNEL_NAME_INFO}`, {
            type: 'channel',
            common: {
                name: `Info ${this.shortId}`,
            },
            native: {},
        });
        await this._adapter.setObjectNotExistsAsync(`${this.fullId}.${CHANNEL_NAME_EVENTS}`, {
            type: 'channel',
            common: {
                name: `Events`,
            },
            native: {},
        });

        await this._adapter.setObjectNotExistsAsync(`${this.fullId}.${CHANNEL_NAME_AUDIO}`, {
            type: 'channel',
            common: {
                name: `Announcements at the door`,
            },
            native: {},
        });

        // Create states in the Info channel
        await this._adapter.upsertState(`${this.infoChannelId}.id`, COMMON_INFO_ID, this._ringIntercom.data.device_id);
        await this._adapter.upsertState(`${this.infoChannelId}.kind`, COMMON_INFO_KIND, this._ringIntercom.data.kind);
        await this._adapter.upsertState(
            `${this.infoChannelId}.description`,
            COMMON_INFO_DESCRIPTION,
            this._ringIntercom.data.description,
        );
        // Firmware version might be available under 'firmware_version'
        await this._adapter.upsertState(
            `${this.infoChannelId}.firmware`,
            COMMON_INFO_FIRMWARE,
            this._ringIntercom.data.firmware_version,
        );

        // Create battery data points
        await this._adapter.upsertState(
            `${this.infoChannelId}.battery_percentage`,
            COMMON_INFO_BATTERY_PERCENTAGE,
            null,
        );
        await this._adapter.upsertState(
            `${this.infoChannelId}.battery_percentage_category`,
            COMMON_INFO_BATTERY_PERCENTAGE_CATEGORY,
            null,
        );

        // Create states in the Events channel
        await this._adapter.upsertState(`${this.eventsChannelId}.ding`, COMMON_EVENTS_INTERCOM_DING, false);

        // Create states in the Audio channel
        await this._adapter.upsertState(
            `${this.audioChannelId}.${STATE_ID_INTERCOM_AUDIO_FILE}`,
            COMMON_INTERCOM_AUDIO_FILE,
            '',
            true,
            true,
        );
        await this._adapter.upsertState(
            `${this.audioChannelId}.${STATE_ID_INTERCOM_AUDIO_PLAY}`,
            COMMON_INTERCOM_AUDIO_PLAY,
            false,
            true,
            true,
        );
        await this.setCallState(false);
        // File and volume are settings of the user, so they have to survive a restart
        const fileId = `${this.audioChannelId}.${STATE_ID_INTERCOM_AUDIO_DEFAULT_FILE}`;
        this._audioFile = `${(await this._adapter.getStateAsync(fileId))?.val ?? ''}`;
        await this._adapter.upsertState(fileId, COMMON_INTERCOM_AUDIO_DEFAULT_FILE, this._audioFile, true, true);
        const volumeId = `${this.audioChannelId}.${STATE_ID_INTERCOM_AUDIO_VOLUME}`;
        this._audioVolume = OwnRingIntercom.toVolume((await this._adapter.getStateAsync(volumeId))?.val);
        await this._adapter.upsertState(volumeId, COMMON_INTERCOM_AUDIO_VOLUME, this._audioVolume, true, true);
        await this._adapter.upsertState(`${this.audioChannelId}.playing`, COMMON_INTERCOM_AUDIO_PLAYING, false);
        await this._adapter.upsertState(`${this.audioChannelId}.last_error`, COMMON_INTERCOM_AUDIO_ERROR, '');

        // Create states for debug and unlock requests
        await this._adapter.upsertState(
            `${this.fullId}.${STATE_ID_DEBUG_REQUEST}`,
            COMMON_DEBUG_REQUEST,
            false,
            true,
            true,
        );
        await this._adapter.upsertState(
            `${this.fullId}.${STATE_ID_INTERCOM_UNLOCK}`,
            COMMON_INTERCOM_UNLOCK_REQUEST,
            false,
            true,
            true,
        );
    }

    private async update(data: IntercomHandsetData): Promise<void> {
        this.debug(`Received Update`);
        await this.updateDeviceInfoObject(data);
        await this.updateBatteryInfo();
    }

    private async updateDeviceInfoObject(data: IntercomHandsetData): Promise<void> {
        await this._adapter.upsertState(`${this.infoChannelId}.id`, COMMON_INFO_ID, data.device_id);
        await this._adapter.upsertState(`${this.infoChannelId}.kind`, COMMON_INFO_KIND, data.kind);
        await this._adapter.upsertState(`${this.infoChannelId}.description`, COMMON_INFO_DESCRIPTION, data.description);
        // Update firmware version if available
        await this._adapter.upsertState(`${this.infoChannelId}.firmware`, COMMON_INFO_FIRMWARE, data.firmware_version);
    }

    private async updateBatteryInfo(): Promise<void> {
        const batteryLevel: number | null = this._ringIntercom.batteryLevel;
        let batteryPercentage = -1;
        if (batteryLevel !== null && batteryLevel !== undefined) {
            batteryPercentage = batteryLevel;
        }

        // Update battery percentage state
        await this._adapter.upsertState(
            `${this.infoChannelId}.battery_percentage`,
            COMMON_INFO_BATTERY_PERCENTAGE,
            batteryPercentage,
        );

        // Determine battery category based on percentage
        let batteryCategory = 'Unknown';
        if (batteryPercentage >= 75) {
            batteryCategory = 'Full';
        } else if (batteryPercentage >= 50) {
            batteryCategory = 'High';
        } else if (batteryPercentage >= 25) {
            batteryCategory = 'Medium';
        } else if (batteryPercentage >= 0) {
            batteryCategory = 'Low';
        }

        // Update battery category state
        await this._adapter.upsertState(
            `${this.infoChannelId}.battery_percentage_category`,
            COMMON_INFO_BATTERY_PERCENTAGE_CATEGORY,
            batteryCategory,
        );
    }

    private async subscribeToEvents(): Promise<void> {
        this.silly(`Start device subscriptions`);
        await this._ringIntercom.subscribeToDingEvents().catch((r: any): void => {
            this.catcher(`Failed subscribing to Ding Events for ${this._ringIntercom.name}`, r);
        });
        this._ringIntercom.onDing.subscribe({
            next: (): void => {
                this.onDing().catch(e =>
                    this._adapter.log.error(`Failed to handle Ding event for ${this.shortId}: ${e}`),
                );
            },
            error: (err: Error): void => {
                this.catcher(`Ding Observer received error`, err);
            },
        });
    }

    private async onDing(): Promise<void> {
        if (this._dingEventBlocker.checkBlock()) {
            this.debug(`Ignore Ding event...`);
            return;
        }
        this.debug(`Received Ding Event`);
        await this._adapter.upsertState(`${this.eventsChannelId}.ding`, COMMON_EVENTS_INTERCOM_DING, true);
        this._adapter.setTimeout((): void => {
            this._adapter
                .upsertState(`${this.eventsChannelId}.ding`, COMMON_EVENTS_INTERCOM_DING, false)
                .catch(e => this._adapter.log.error(e));
        }, 1000);
    }
}
