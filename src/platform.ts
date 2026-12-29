/**
 * The Homebridge platform (SPEC section 7): one occupancy sensor accessory per wanted sensor, the optional override
 * switch, and the engine that keeps them up to date.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { API, CharacteristicValue, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import { AddressWatcher } from './address-watch.js';
import type { AddressDeps } from './addresses.js';
import { parseConfig } from './config.js';
import type { BusyLightConfig, ConfigIssue } from './config.js';
import { BusyLightEngine, ClockTimer, systemClock } from './engine.js';
import type { Clock } from './engine.js';
import { ensureStorageDir } from './files.js';
import type { LifxClient } from './lifx.js';
import { withDebug } from './log.js';
import type { Log } from './log.js';
import { HOME_APP_SENDER } from './inputs.js';
import { callSwitchTimeout, validation } from './messages.js';
import { SENSOR_KEYS, SENSOR_NAMES, SENSOR_STATUSES } from './model.js';
import type { SensorKey, Status } from './model.js';
import { PLATFORM_NAME, PLUGIN_NAME, RESET_MARKER, packageVersion } from './names.js';
import { readState } from './state.js';
import { StatusInputServer } from './status-api.js';
import type { InputServerOptions } from './status-api.js';

export const MANUFACTURER = 'Busy Light';
export const SENSOR_MODEL = 'Status sensor';
export const OVERRIDE_MODEL = 'Override switch';
export const CALL_SWITCH_MODEL = 'Call switch';
export const WORKING_SWITCH_MODEL = 'Working switch';

/** UUIDs come from the key, never the display name, so renaming keeps rooms and automations (SPEC 7 item 3). */
export function sensorUuidSeed(key: SensorKey): string {
  // The Meeting Soon sensor's seed is written as the build prompt gave it (SPEC 7 item 3).
  return key === 'meetingSoon' ? 'busy-light:sensor:meeting-soon' : `busy-light:sensor:${key}`;
}

export const OVERRIDE_UUID_SEED = 'busy-light:override';
export const CALL_SWITCH_UUID_SEED = 'busy-light:call-switch';
export const WORKING_SWITCH_UUID_SEED = 'busy-light:working-switch';

/** Whether a sensor detects occupancy for a status. While it is unknown no sensor does, and all show No Response. */
export function sensorOn(key: SensorKey, status: Status | null): boolean {
  return status !== null && status !== 'unknown' && status !== 'notWorking' && SENSOR_STATUSES[key].includes(status);
}

/**
 * The accessories whose setting has a mistake in it, by UUID seed: whether they are wanted is not known, so none of
 * them is removed (SPEC 7 item 6).
 */
export function doubtfulSeeds(issues: ConfigIssue[]): string[] {
  const seeds: string[] = [];
  for (const { path: at } of issues) {
    if (/^sensors(\[|$)/.test(at)) {
      seeds.push(...SENSOR_KEYS.map(sensorUuidSeed));
    } else if (at === 'overrideSwitch') {
      seeds.push(OVERRIDE_UUID_SEED);
    } else if (at === 'callSwitch' || at === 'callSwitch.enabled') {
      seeds.push(CALL_SWITCH_UUID_SEED);
    } else if (at === 'workingSwitch' || at === 'workingSwitch.enabled') {
      seeds.push(WORKING_SWITCH_UUID_SEED);
    }
  }
  return seeds;
}

/** Test seams: a clock, a LIFX client, and the status input's server factory (so no test opens a socket). */
export interface PlatformDeps {
  clock?: Clock;
  lifx?: LifxClient;
  createServer?: InputServerOptions['createServer'];
  /** The host name check of the address change notice (SPEC 18.11), replaced in tests. */
  addresses?: AddressDeps;
}

export class BusyLightPlatform implements DynamicPlatformPlugin {
  readonly config: BusyLightConfig;
  engine: BusyLightEngine | null = null;
  /** The status API (SPEC 18.3), while `statusInput.enabled` is on. */
  inputServer: StatusInputServer | null = null;
  /** The address change notice (SPEC 18.11 item 6), while `statusInput.enabled` is on. */
  addressWatcher: AddressWatcher | null = null;
  private readonly log: Log;
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly sensors = new Map<SensorKey, Service>();
  /** What each sensor detects; null while the status is unknown, which the Home app shows as No Response (SPEC 7 item 10). */
  private readonly detected = new Map<SensorKey, boolean | null>();
  private readonly doubtful: string[];
  private overrideAccessory: PlatformAccessory | null = null;
  /** The On a Call switch (SPEC 18.9), when enabled. Its context holds `callOnAt`, the time it was turned on. */
  private callAccessory: PlatformAccessory | null = null;
  /** The Working switch (SPEC 6.6, 7 item 9), when enabled. Its context holds `working`, true while it is on. */
  private workingAccessory: PlatformAccessory | null = null;
  private readonly callTimer: ClockTimer;
  private readonly clock: Clock;

  constructor(
    log: Logging,
    rawConfig: PlatformConfig,
    private readonly api: API,
    private readonly deps: PlatformDeps = {},
  ) {
    const { config, issues } = parseConfig(rawConfig);
    this.config = config;
    this.doubtful = doubtfulSeeds(issues);
    this.clock = deps.clock ?? systemClock;
    this.callTimer = new ClockTimer(this.clock);
    this.log = withDebug(log, config.debug);
    for (const issue of issues) {
      this.log[issue.level](validation(issue.path, issue.message));
    }
    this.api.on('didFinishLaunching', () => {
      try {
        this.start();
      } catch (err) {
        this.log.error(`Could not start: ${(err as Error).message}`);
        for (const accessory of this.cached.values()) {
          this.noResponse(accessory);
        }
      }
    });
    this.api.on('shutdown', () => {
      this.inputServer?.stop();
      this.addressWatcher?.stop();
      this.stopCallTimer();
      this.engine?.stop();
    });
  }

  /** The error HomeKit shows as No Response. */
  private unreachable(): Error {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  /**
   * An accessory kept but not in use, after a mistake in its setting or when Busy Light could not start: it shows No
   * Response and refuses a change, instead of an old state and a switch that does nothing (SPEC 7 item 10).
   */
  private noResponse(accessory: PlatformAccessory): void {
    const { Service: S, Characteristic: C } = this.api.hap;
    const refuse = (): never => {
      throw this.unreachable();
    };
    for (const [type, characteristic] of [[S.OccupancySensor, C.OccupancyDetected], [S.Switch, C.On]] as const) {
      const found = accessory.getService(type)?.getCharacteristic(characteristic);
      found?.onGet(refuse);
      if (type === S.Switch) {
        found?.onSet(refuse);
      }
      found?.updateValue(this.unreachable());
    }
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  start(): void {
    const storageDir = ensureStorageDir(this.api.user.storagePath());
    this.resetIfPending(storageDir);
    // The address senders were last given, from the previous state file, before the engine writes a new one.
    const previous = readState(storageDir)?.statusInput;
    const record = { advertised: previous?.advertised ?? null, addressChange: previous?.addressChange ?? null };
    this.setupAccessories();
    this.engine = new BusyLightEngine({
      config: this.config,
      storageDir,
      log: this.log,
      version: packageVersion(),
      clock: this.deps.clock,
      lifx: this.deps.lifx,
      override: this.overrideAccessory?.context.override === true,
      working: this.workingAccessory ? this.workingAccessory.context.working !== false : true,
      onStatus: (status) => this.showStatus(status),
      onMeetingSoon: (on) => this.showMeetingSoon(on),
    });
    const id = this.engine.inputServerStatus().id;
    this.engine.inputServerStatus = () => ({ listening: false, error: null, id, ...record });
    this.engine.start();
    this.restoreCallSwitch();
    if (this.config.statusInput.enabled) {
      this.inputServer = new StatusInputServer({
        config: this.config.statusInput,
        engine: this.engine,
        log: this.log,
        version: packageVersion(),
        storageDir,
        now: this.deps.clock?.now,
        createServer: this.deps.createServer,
      });
      const server = this.inputServer;
      const watcher = new AddressWatcher({
        log: this.log, previous: record, addresses: this.deps.addresses, now: this.deps.clock?.now, onChange: () => this.engine?.writeState(),
      });
      this.addressWatcher = watcher;
      this.engine.inputServerStatus = () => ({ ...server.state, id: server.id, ...watcher.record() });
      void server.start().then(() => this.engine?.writeState());
      watcher.start();
    }
  }

  /**
   * After Reset on the settings page (SPEC 7 item 6, 10.3 item 6): every cached accessory is unregistered, so the
   * sensors and the switch come back fresh, and the marker is deleted.
   */
  private resetIfPending(storageDir: string): void {
    const marker = path.join(storageDir, RESET_MARKER);
    if (!fs.existsSync(marker)) {
      return;
    }
    const cached = [...this.cached.values()];
    if (cached.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, cached);
    }
    this.cached.clear();
    fs.rmSync(marker, { force: true });
  }

  /** Creates or restores the wanted accessories and unregisters the rest (SPEC 7 item 6). */
  setupAccessories(): void {
    const { Service: S, Characteristic: C } = this.api.hap;
    const keep = new Set<string>();
    const version = packageVersion();

    for (const key of this.config.sensors) {
      const uuid = this.api.hap.uuid.generate(sensorUuidSeed(key));
      const name = `${this.config.name} ${SENSOR_NAMES[key]}`;
      keep.add(uuid);
      const { accessory, renamed } = this.accessory(uuid, name);
      accessory.getService(S.AccessoryInformation)!
        .setCharacteristic(C.Manufacturer, MANUFACTURER)
        .setCharacteristic(C.Model, SENSOR_MODEL)
        .setCharacteristic(C.SerialNumber, key)
        .setCharacteristic(C.FirmwareRevision, version);
      const service = accessory.getService(S.OccupancySensor) ?? accessory.addService(S.OccupancySensor, name);
      this.name(service, name, renamed);
      this.sensors.set(key, service);
      service.getCharacteristic(C.OccupancyDetected).onGet(() => {
        const on = this.detected.get(key) ?? null;
        if (on === null) {
          throw this.unreachable();
        }
        return on ? C.OccupancyDetected.OCCUPANCY_DETECTED : C.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
      });
      // Not known until the calendars have been read.
      this.show(key, null);
    }

    if (this.config.overrideSwitch) {
      const uuid = this.api.hap.uuid.generate(OVERRIDE_UUID_SEED);
      const name = `${this.config.name} Override`;
      keep.add(uuid);
      const { accessory, renamed } = this.accessory(uuid, name);
      accessory.context.override = accessory.context.override === true;
      accessory.getService(S.AccessoryInformation)!
        .setCharacteristic(C.Manufacturer, MANUFACTURER)
        .setCharacteristic(C.Model, OVERRIDE_MODEL)
        .setCharacteristic(C.SerialNumber, 'override')
        .setCharacteristic(C.FirmwareRevision, version);
      const service = accessory.getService(S.Switch) ?? accessory.addService(S.Switch, name);
      this.name(service, name, renamed);
      service.updateCharacteristic(C.On, accessory.context.override);
      service.getCharacteristic(C.On)
        .onGet(() => accessory.context.override === true)
        .onSet((value: CharacteristicValue) => this.setOverride(value === true));
      this.overrideAccessory = accessory;
    }

    if (this.config.callSwitch.enabled) {
      const uuid = this.api.hap.uuid.generate(CALL_SWITCH_UUID_SEED);
      const name = `${this.config.name} On a Call`;
      keep.add(uuid);
      const { accessory, renamed } = this.accessory(uuid, name);
      if (typeof accessory.context.callOnAt !== 'number') {
        accessory.context.callOnAt = null;
      }
      accessory.getService(S.AccessoryInformation)!
        .setCharacteristic(C.Manufacturer, MANUFACTURER)
        .setCharacteristic(C.Model, CALL_SWITCH_MODEL)
        .setCharacteristic(C.SerialNumber, 'call-switch')
        .setCharacteristic(C.FirmwareRevision, version);
      const service = accessory.getService(S.Switch) ?? accessory.addService(S.Switch, name);
      this.name(service, name, renamed);
      service.updateCharacteristic(C.On, accessory.context.callOnAt !== null);
      service.getCharacteristic(C.On)
        .onGet(() => accessory.context.callOnAt !== null)
        .onSet((value: CharacteristicValue) => this.setCall(value === true));
      this.callAccessory = accessory;
    }

    if (this.config.workingSwitch.enabled) {
      const uuid = this.api.hap.uuid.generate(WORKING_SWITCH_UUID_SEED);
      const name = `${this.config.name} Working`;
      keep.add(uuid);
      const { accessory, renamed } = this.accessory(uuid, name);
      // It starts on (SPEC 7 item 9).
      accessory.context.working = accessory.context.working !== false;
      accessory.getService(S.AccessoryInformation)!
        .setCharacteristic(C.Manufacturer, MANUFACTURER)
        .setCharacteristic(C.Model, WORKING_SWITCH_MODEL)
        .setCharacteristic(C.SerialNumber, 'working-switch')
        .setCharacteristic(C.FirmwareRevision, version);
      const service = accessory.getService(S.Switch) ?? accessory.addService(S.Switch, name);
      this.name(service, name, renamed);
      service.updateCharacteristic(C.On, accessory.context.working);
      service.getCharacteristic(C.On)
        .onGet(() => accessory.context.working !== false)
        .onSet((value: CharacteristicValue) => this.setWorking(value === true));
      this.workingAccessory = accessory;
    }

    // A mistake in a setting never removes an accessory, with its room and automations.
    const doubtful = new Set(this.doubtful.map((seed) => this.api.hap.uuid.generate(seed)));
    for (const accessory of this.cached.values()) {
      if (!keep.has(accessory.UUID) && doubtful.has(accessory.UUID)) {
        keep.add(accessory.UUID);
        this.noResponse(accessory);
      }
    }

    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      for (const a of stale) {
        this.cached.delete(a.UUID);
      }
    }
  }

  /** `renamed` is true for a new accessory and for one whose name in the settings changed. */
  private accessory(uuid: string, name: string): { accessory: PlatformAccessory; renamed: boolean } {
    let accessory = this.cached.get(uuid);
    const renamed = accessory?.displayName !== name;
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.set(uuid, accessory);
    } else if (accessory.displayName !== name) {
      accessory.displayName = name;
      this.api.updatePlatformAccessories([accessory]);
    }
    return { accessory, renamed };
  }

  /** The service name, and ConfiguredName where the service supports it (Homebridge 2, SPEC 7 item 7). */
  // TODO(alex): HAP-NodeJS 2.2 lists ConfiguredName on neither OccupancySensor nor Switch, so this sets Name only.
  // Many Homebridge 2 plugins add it as an optional characteristic anyway; say if that is wanted.
  // It is set only for a new or renamed accessory, so a name changed in the Home app stays (SPEC 7 item 7).
  private name(service: Service, name: string, renamed: boolean): void {
    const C = this.api.hap.Characteristic;
    service.setCharacteristic(C.Name, name);
    const configured = C.ConfiguredName;
    if (renamed && configured && (service.testCharacteristic(configured) || service.optionalCharacteristics.some((c) => c.UUID === configured.UUID))) {
      service.setCharacteristic(configured, name);
    }
  }

  /** Stores the switch and answers HomeKit at once; the status and the bulb follow without holding up the Home app. */
  private setOverride(on: boolean): void {
    if (this.overrideAccessory) {
      this.overrideAccessory.context.override = on;
      this.api.updatePlatformAccessories([this.overrideAccessory]);
    }
    void this.engine?.setOverride(on);
  }

  /** The Working switch from HomeKit (SPEC 6.6): stored and answered at once; the status and the bulb follow. */
  private setWorking(on: boolean): void {
    if (this.workingAccessory) {
      this.workingAccessory.context.working = on;
      this.api.updatePlatformAccessories([this.workingAccessory]);
    }
    void this.engine?.setWorking(on);
  }

  /**
   * The On a Call switch turned on or off from HomeKit (SPEC 18.9 item 2). HomeKit is answered at once; the report and
   * the status follow. Turning it on again while it is on starts the safety period again.
   */
  private setCall(on: boolean): void {
    const accessory = this.callAccessory;
    if (!accessory) {
      return;
    }
    accessory.context.callOnAt = on ? this.clock.now() : null;
    this.api.updatePlatformAccessories([accessory]);
    this.stopCallTimer();
    if (on) {
      this.startCallTimer(accessory.context.callOnAt as number);
      void this.engine?.report({ sender: HOME_APP_SENDER, status: 'inCall', app: null, via: 'switch', auth: null, ttlMs: null });
    } else {
      void this.engine?.clearInput(HOME_APP_SENDER, null);
    }
  }

  /** After a restart: the switch is on again with the time remaining, or turned off when the time has passed (18.9 item 3). */
  private restoreCallSwitch(): void {
    const onAt = this.callAccessory?.context.callOnAt;
    if (typeof onAt !== 'number') {
      return;
    }
    if (this.clock.now() >= onAt + this.callHoursMs) {
      this.callTimedOut();
      return;
    }
    this.startCallTimer(onAt);
    void this.engine?.report({ sender: HOME_APP_SENDER, status: 'inCall', app: null, via: 'switch', auth: null, ttlMs: null });
  }

  private get callHoursMs(): number {
    return this.config.callSwitch.hours * 3_600_000;
  }

  /** Clamped to Node's largest delay and set again when it fires early (SPEC 8.1 item 5), for a clock that was wrong. */
  private startCallTimer(onAt: number): void {
    this.callTimer.set(onAt + this.callHoursMs, () => this.callTimedOut());
  }

  private stopCallTimer(): void {
    this.callTimer.clear();
  }

  /** The safety timeout (SPEC 18.9 item 3): the switch turns itself off and its report is withdrawn. */
  private callTimedOut(): void {
    const accessory = this.callAccessory;
    if (!accessory) {
      return;
    }
    accessory.context.callOnAt = null;
    this.api.updatePlatformAccessories([accessory]);
    accessory.getService(this.api.hap.Service.Switch)?.updateCharacteristic(this.api.hap.Characteristic.On, false);
    this.log.info(callSwitchTimeout(this.config.name, this.config.callSwitch.hours));
    void this.engine?.clearInput(HOME_APP_SENDER, null);
  }

  /** The On a Call switch's accessory (tests). */
  callSwitchAccessory(): PlatformAccessory | null {
    return this.callAccessory;
  }

  /** Every sensor follows the status: not working turns them all off, and unknown shows No Response (SPEC 7 item 10). */
  showStatus(status: Status): void {
    for (const key of this.sensors.keys()) {
      // Meeting Soon follows the warning, which only runs while the status is Available.
      const on = key === 'meetingSoon' ? status === 'available' && this.detected.get(key) === true : sensorOn(key, status);
      this.show(key, status === 'unknown' ? null : on);
    }
  }

  /** The Meeting Soon sensor detects occupancy during the meeting warning (SPEC 6.7 item 5, 7). */
  showMeetingSoon(on: boolean): void {
    if (this.sensors.has('meetingSoon') && (on || this.detected.get('meetingSoon') !== null)) {
      this.show('meetingSoon', on);
    }
  }

  private show(key: SensorKey, on: boolean | null): void {
    const C = this.api.hap.Characteristic;
    this.detected.set(key, on);
    this.sensors.get(key)?.getCharacteristic(C.OccupancyDetected).updateValue(on === null ? this.unreachable()
      : on ? C.OccupancyDetected.OCCUPANCY_DETECTED : C.OccupancyDetected.OCCUPANCY_NOT_DETECTED);
  }

  /** The sensors currently in use, by key (for tests). */
  sensorServices(): Map<SensorKey, Service> {
    return this.sensors;
  }
}
