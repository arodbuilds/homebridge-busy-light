/**
 * Log lines, verbatim from SPEC section 12. Every line the plugin and the CLI write about sign-in, sources, status
 * and the bulb comes from here. None of them carries a password, token, device code, calendar address or anything
 * about an event except counts and times.
 */

/** The instructions to send a Microsoft 365 administrator (SPEC 4.3.1). */
export const ADMIN_HELP_URL = 'https://github.com/arodbuilds/homebridge-busy-light/blob/latest/docs/microsoft-365-admin-request.md';

export function microsoftCode(name: string, verificationUri: string, userCode: string): string {
  return `${name}: Microsoft sign-in needed. Open ${verificationUri} and enter the code ${userCode}.`;
}

export function microsoftDone(name: string): string {
  return `${name}: signed in to Microsoft 365.`;
}

export function microsoftRefused(name: string, reason: string): string {
  return `${name}: Microsoft did not allow the sign-in: ${reason}. This needs your Microsoft 365 administrator. ` +
    `Instructions to send them: ${ADMIN_HELP_URL}`;
}

/** The issues page, where a report that Microsoft 365 sign-in works lifts its experimental label (SPEC 4.3, 12). */
export const ISSUES_URL = 'https://github.com/arodbuilds/homebridge-busy-light/issues';

/** SPEC 12 "Microsoft experimental" (from build 3.3): once at startup for each Microsoft 365 calendar. */
export function microsoftExperimental(name: string): string {
  return `${name}: Microsoft 365 sign-in is experimental. If it works for you, please say so at ${ISSUES_URL}.`;
}

export function microsoftGaveUp(name: string): string {
  return `${name}: the sign-in code was not used. Restart Homebridge or run "homebridge-busy-light login" to try again.`;
}

/** `label (ip)`, or the serial number when the bulb did not give a name. */
export function bulbName(bulb: { label: string; serial: string }): string {
  return bulb.label || bulb.serial;
}

/** From build 3.2 every bulb in use, in the order of `lifx.bulbs` (SPEC 12, 13.3). */
export function bulbsFound(bulbs: { label: string; serial: string; host: string }[], using: { label: string; serial: string }[]): string {
  return `LIFX bulbs found: ${bulbs.map((b) => `${bulbName(b)} (${b.host})`).join(', ')}. Using ${using.map(bulbName).join(', ')}.`;
}

export function noBulb(): string {
  return 'No LIFX bulb was found on the network. Check that it is on, or enter its IP address in the plugin settings.';
}

export function severalBulbs(bulbs: { label: string; serial: string }[]): string {
  return `More than one LIFX bulb was found: ${bulbs.map(bulbName).join(', ')}. Choose the bulbs to use in the plugin settings.`;
}

/** Not in the SPEC 12 table as first written; added in build 1 (SPEC 17) for a bulb named in `lifx.bulbs` that matches no bulb found. */
export function bulbNotNamed(wanted: string, bulbs: { label: string; serial: string; host: string }[]): string {
  return `No LIFX bulb named ${wanted} was found. Bulbs found: ${bulbs.map((b) => `${bulbName(b)} (${b.host})`).join(', ')}.`;
}

export function bulbSilent(host: string): string {
  return `The LIFX bulb at ${host} did not answer.`;
}

export function bulbBack(host: string): string {
  return `The LIFX bulb at ${host} is answering again.`;
}

/**
 * The CLI `status` line under a bulb that did not answer its last send (SPEC 10.2 item 1, from build 3.3), the sentence
 * Right now shows (11.3 B): a bulb that lost the network keeps its last color.
 */
export function bulbNotAnswering(label: string): string {
  return `${label} is not answering, so it may still show an old color.`;
}

/** `1 minute`, `2 minutes`: a count with its noun, singular when the count is 1. */
export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * A time as `h:mm AM` or `h:mm PM` in the host's time zone (SPEC 12). From build 3.3 it is built from the clock, not the
 * locale, so every locale writes it the same way: on the Pi the locale gave `9:00 am`.
 */
export function formatTime(ms: number): string {
  const d = new Date(ms);
  const hours = d.getHours();
  return `${hours % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
}

/** Calendar days from one time to another in the host's time zone: 0 the same day, 1 the next, and so on. */
function calendarDays(from: number, to: number): number {
  const day = (ms: number) => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  return Math.round((day(to) - day(from)) / 86_400_000);
}

/**
 * A time with its day when it is not today (SPEC 12 `{when}`, 11.3 G): `{h:mm AM/PM}` today, `tomorrow at {time}`,
 * `{weekday} at {time}` within the next 6 days, else `{Month day} at {time}`. Days are counted by the calendar in the
 * host's time zone; weekdays and months are named in English, as every word around them is.
 */
export function formatWhen(ms: number, now: number): string {
  const time = formatTime(ms);
  const days = calendarDays(now, ms);
  if (days === 0) {
    return time;
  }
  if (days === 1) {
    return `tomorrow at ${time}`;
  }
  const date = new Date(ms);
  if (days > 1 && days <= 6) {
    return `${date.toLocaleDateString('en-US', { weekday: 'long' })} at ${time}`;
  }
  return `${date.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })} at ${time}`;
}

/**
 * `light on ({n} bulbs)` when more than one bulb is configured, `light on at {host}` for one bulb (or none named) at a
 * known address, `light on` while it is still being found, or `light off` (SPEC 12). From build 3.3 `configured` counts
 * the entries of `lifx.host`, or else of `lifx.bulbs`, not the bulbs remembered in light.json; `hosts` are the
 * addresses known at startup.
 */
export function startup(version: string, calendars: number, light: { enabled: boolean; configured: number; hosts: string[] }, sensors: number): string {
  const lightPart = !light.enabled ? 'off'
    : light.configured > 1 ? `on (${light.configured} bulbs)`
      : light.hosts.length === 1 ? `on at ${light.hosts[0]}` : 'on';
  return `Busy Light ${version}: ${count(calendars, 'calendar')}, light ${lightPart}, ${count(sensors, 'sensor')}.`;
}

export function noCalendars(): string {
  return 'No calendars are set up yet. Open the plugin settings to add one.';
}

/**
 * `Status: In a meeting (Work, until 2:30 PM).` The parenthesis is left out with no reason, `until` with no time. The
 * time carries its day when it is not today, by the clock at `now` (`until tomorrow at 9:00 AM`).
 */
export function statusLine(displayName: string, reason: { source: string | null; until: number | null } | null, now = Date.now()): string {
  const parts: string[] = [];
  if (reason?.source) {
    parts.push(reason.source);
  }
  if (reason?.until != null) {
    parts.push(`until ${formatWhen(reason.until, now)}`);
  }
  return parts.length ? `Status: ${displayName} (${parts.join(', ')}).` : `Status: ${displayName}.`;
}

/** SPEC 10.2 item 1 and 11.3 B: under a status shown while a calendar cannot be read. */
export function calendarsUnread(names: string[]): string {
  return `${names.join(', ')} could not be read, so a meeting may be missing.`;
}

/** With `unread`, the calendars not read while another was (SPEC 6.5 item 3); without, none could be read. */
export function statusUnknown(unread: string[] = []): string {
  return unread.length ? `Status unknown: ${calendarsUnread(unread)}` : 'Status unknown: none of your calendars could be read.';
}

export function icloudDiscovery(name: string, found: string[], used: string[]): string {
  const list = (names: string[]) => (names.length ? names.join(', ') : 'none');
  return `${name}: calendars found: ${list(found)}. In use: ${list(used)}.`;
}

/** Once per discovery, when the source lists its calendars and others exist on the account. */
export function calendarsNotInUse(name: string, names: string[]): string {
  return `${name}: calendars not in use: ${names.join(', ')}. Tick them in the plugin settings to use them.`;
}

/** Once, until the calendar is found again. `calendar` is its name, never its id. */
export function listedCalendarGone(name: string, calendar: string): string {
  return `${name}: the calendar "${calendar}" was not found. It may have been deleted or unshared.`;
}

export function sourceFailed(name: string, reason: string, minutes: number): string {
  return `${name}: could not be read (${reason}). Trying again in ${count(minutes, 'minute')}.`;
}

/** SPEC 12 "Repeat limit": once per source, when a recurring series reaches the safety cap of 5.4 item 3. */
export function repeatLimit(name: string): string {
  return `${name}: a recurring event repeats too often to read in full, so some of its occurrences are left out.`;
}

export function sourceRecovered(name: string): string {
  return `${name}: working again.`;
}

export function icloudRejected(name: string): string {
  return `${name}: iCloud did not accept the Apple Account email and app-specific password. Check them in the plugin settings.`;
}

/** `{path}: {message}` for a configuration issue. */
export function validation(path: string, message: string): string {
  return `${path}: ${message}`;
}

/** SPEC 12 "Sender changed": a sender's report, when it is new or its status or app changed. */
export function senderReports(sender: string, displayName: string, app: string | null): string {
  return app ? `${sender} reports ${displayName} from ${app}.` : `${sender} reports ${displayName}.`;
}

export function senderCleared(sender: string): string {
  return `${sender} cleared its status.`;
}

export function senderExpired(sender: string): string {
  return `${sender}'s status expired.`;
}

export function inputStarted(port: number): string {
  return `Status input is listening on port ${port}.`;
}

/** SPEC 12 "Input failed": a port in use, or another short reason (null for a port in use). */
export function inputFailed(port: number, reason: string | null): string {
  return reason === null ? `Status input could not start: port ${port} is already in use.` : `Status input could not start: ${reason}.`;
}

export function inputWrongKey(ip: string): string {
  return `Status input: refused a request with a wrong key from ${ip}.`;
}

export function inputClockOff(ip: string, seconds: number): string {
  return `Status input: refused a request from ${ip} whose clock is ${seconds} seconds off.`;
}

export function inputPlainKeyOff(ip: string): string {
  return `Status input: refused a request from ${ip} that sent the key itself. Turn on Allow the plain key, or have that app sign its requests.`;
}

export function inputNotLocal(ip: string): string {
  return `Status input: refused a request from ${ip}, which is not on the local network.`;
}

/** Address changed (SPEC 18.11 item 6): from one IPv4 address to another, once per change. */
export function addressChanged(from: string, to: string): string {
  return `Homebridge's address changed from ${from} to ${to}. Apps that use the old address need the new setup code.`;
}

/** SPEC 12 "Working off" (6.6): the switch turned off, or was restored off at startup. */
export function workingOff(name: string): string {
  return `${name} Working turned off. The light stays off until it is turned on.`;
}

/** SPEC 12 "Working on" (6.6). */
export function workingOn(name: string): string {
  return `${name} Working turned on.`;
}

/** The CLI `status` line while the Working switch is off (SPEC 10.2 item 1), in place of the status line. */
export function notWorkingLine(): string {
  return 'Status: Not working (the Working switch is off).';
}

/** SPEC 12 "Call switch timeout", with the singular noun for 1 (12 item 1). */
export function callSwitchTimeout(name: string, hours: number): string {
  return `${name} On a Call turned itself off after ${count(hours, 'hour')}.`;
}
