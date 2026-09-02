import type {
  BleDeviceInfo,
  CharacteristicBinding,
  ConnectionContext,
  ScaleAdapterCore,
  GattWiring,
  MultiCharNotify,
  ScaleReading,
  UserProfile,
  BodyComposition,
} from '../interfaces/scale-adapter.js';
import { uuid16, buildPayload } from './body-comp-helpers.js';
import { bleLog } from '../ble/types.js';
import { isHutbitOemAdvert } from './lefu-signature.js';
import type { MatchDescriptor } from './match-descriptor.js';

// ─── Robi S9 (Lefu / Fitdays FFB0-new protocol) ─────────────────────────────

const CHR_FFB1 = uuid16(0xffb1); // write (handshake)
const CHR_FFB2 = uuid16(0xffb2); // notify (live frames)
const CHR_FFB3 = uuid16(0xffb3); // indicate (final result) - see binding note

/**
 * Captured handshake (#228 HCI snoop, Fitdays app). Replayed verbatim: the
 * 20-byte frames carry a trailer checksum whose algorithm is not cracked, plus a
 * unix-timestamp + token in the B1 frames, so regenerating them is unsafe. The
 * timestamp is therefore stale on replay; the scale appears to accept it for a
 * weigh-in. Order = seq 00..0a as the app sent them.
 */
const HANDSHAKE: string[] = [
  '000300b000000000000000000000000000000010',
  '011000b16a2eefa9003c01aa1e55b20f1b581403',
  '021000b16a2eefa9003c01aa1e55b20f1b581403',
  '030600b201aa1e55b20000000000000000000002',
  '040200bd09000000000000000000000000000006',
  '051000b16a2eefa9003c01aa1e55b20f1b581403',
  '061000b16a2eefa9003c01aa1e55b20f1b581403',
  '070600b201aa1e55b20000000000000000000002',
  '081000b16a2eefa9003c01aa1e55b20f1b581403',
  '090300b001000000000000000000000000000011',
  '0a0300b002000000000000000000000000000012',
];

// Weight is stored as a 3-byte big-endian gram count in the A3 result frame
// (#248: 01 2d c2 = 77250 g = 77.25 kg). The earlier #228 guess treated the high
// gram bytes (01 2c..) as a constant prefix because both prior captures were
// ~77 kg; they are not constant, they are the weight.
const WEIGHT_OFFSET = 5;
const WEIGHT_BYTES = 3;
const WEIGHT_DIV = 1000;

/**
 * Impedance is a 3-byte big-endian ohm value immediately after the weight:
 *
 *   A3 (live result):  [seq][len][00][a3][flag][weight u24 BE g][impedance u24 BE][trailer]
 *   A4 (stored record):[seq][len][00][a4][ts u32 BE][weight u32 BE g][impedance u24 BE][trailer]
 *
 * The A4 frames a scale replays on connect carry the field in the same position
 * relative to the weight, four bytes later because of the timestamp prefix.
 *
 * Zero is not a measurement. The scale reports it when the weighing completed
 * without a usable bioimpedance circuit — socks, or feet not spanning both
 * electrode pairs — and a frame captured that way is all zeroes after the
 * weight. Zero therefore falls through to the BIA estimate rather than being
 * surfaced as "0 ohm", which would otherwise reach the body-composition maths
 * as a division by zero.
 */
const IMPEDANCE_OFFSET = 8;
const IMPEDANCE_BYTES = 3;

/**
 * Accepted whole-body impedance range. Adult foot-to-foot BIA on this class of
 * scale sits between roughly 300 and 900 ohm; the wider bounds reject a
 * mis-framed notification without second-guessing an unusual body. An out-of-band
 * value is logged rather than dropped in silence, so a unit that reports outside
 * the range is diagnosable from its log instead of reading as "this scale sends
 * no impedance".
 */
const IMPEDANCE_MIN_OHM = 150;
const IMPEDANCE_MAX_OHM = 1200;

/**
 * Adapter for the Robi S9 smart scale (Fitdays app, Lefu-style FFB0 protocol).
 *
 * Shares service 0xFFB0 with the openScale MGB family but speaks a different
 * 20-byte frame protocol (`[seq][len][00][type][payload][trailer]`): the phone
 * runs a B0/B1/B2/BD handshake on FFB1, the scale streams A2 live frames on FFB2
 * (notify) and the final result as an A3 frame on FFB3 (indicate). The MGB
 * adapter sent the wrong init and never subscribed FFB3, so the scale dropped
 * the link before any reading (#228).
 *
 * Decoded from the reporter's HCI snoop. The handshake (the fix for the
 * disconnect) is replayed verbatim; the weight scale is confirmed against a
 * known-weight capture (#248). Raw impedance follows the weight in the same
 * frame and is read from there, so body composition is measured rather than
 * estimated whenever the scale reports a non-zero value. The vendor's own
 * body-composition frames remain scrambled and undecoded; the BIA model is
 * used instead.
 */
export class RobiS9Adapter implements ScaleAdapterCore, GattWiring, MultiCharNotify {
  readonly name = 'Robi S9';
  readonly match: MatchDescriptor = {
    priority: 40,
    custom: true,
    names: { includes: ['robi'] },
    serviceUuids: ['ffb0'],
    charUuids: ['ffb3'],
  };
  // Legacy single-char fields (unused in multi-char mode).
  readonly charNotifyUuid = CHR_FFB2;
  readonly charWriteUuid = CHR_FFB1;
  readonly normalizesWeight = true;

  // FFB3 is physically an indicate characteristic, but the shared subscribe loop
  // only auto-subscribes bindings of type 'notify'. node-ble/noble enable
  // indications transparently from the char's real properties, so declare it
  // 'notify' to get it subscribed (same pattern as BeurerBf720).
  readonly characteristics: CharacteristicBinding[] = [
    { uuid: CHR_FFB1, type: 'write' },
    { uuid: CHR_FFB2, type: 'notify' },
    { uuid: CHR_FFB3, type: 'notify' },
  ];

  private cachedWeight = 0;
  private cachedImpedance = 0;
  private final = false;

  matches(device: BleDeviceInfo): boolean {
    const name = (device.localName || '').toLowerCase();
    // Swan/Icomon/YG are the openScale MGB protocol, not this one.
    if (name.startsWith('swan') || name === 'icomon' || name === 'yg') return false;
    if (name.includes('robi')) return true;

    // Hutbit units expose an (unused) FFB3 too, and their local name does not
    // survive every transport (the ESPHome proxy delivers an empty name), so the
    // swan-name guard above cannot catch a rebranded Hutbit here. Bow out of the
    // Lefu OEM advertisement fingerprint before claiming nameless FFB0 (#278);
    // otherwise this adapter wins post-discovery re-resolution and replays a
    // handshake the Hutbit rejects. This MUST be the same predicate the Hutbit
    // claims on: bowing out of a wider set than the Hutbit takes would strand
    // the device on MGB, which cannot parse this family's frames.
    if (isHutbitOemAdvert(device)) return false;

    // Nameless: require the FFB0 vendor service AND the FFB3 result characteristic
    // (post-discovery) to disambiguate from MGB scales, which expose FFB1/FFB2
    // but not the FFB3 indicate result char.
    const uuids = (device.serviceUuids || []).map((u) => u.toLowerCase());
    const hasFfb0 = uuids.some((u) => u === 'ffb0' || u === uuid16(0xffb0));
    const chars = (device.characteristicUuids || []).map((u) => u.toLowerCase());
    const hasFfb3 = chars.some((u) => u === 'ffb3' || u === CHR_FFB3);
    return hasFfb0 && hasFfb3;
  }

  async onConnected(ctx: ConnectionContext): Promise<void> {
    this.cachedWeight = 0;
    this.cachedImpedance = 0;
    this.final = false;
    for (const hex of HANDSHAKE) {
      await ctx.write(CHR_FFB1, Buffer.from(hex, 'hex'), true);
      await new Promise((r) => setTimeout(r, 150));
    }
    bleLog.debug('Robi S9: handshake sent');
  }

  parseCharNotification(_charUuid: string, data: Buffer): ScaleReading | null {
    if (data.length < 11 || data[2] !== 0x00) return null;
    bleLog.debug(`Robi S9 frame: ${data.toString('hex')}`);

    // Final result arrives as the A3 frame on FFB3. A2 (live) frames use a
    // different alignment and are treated as progress only. A3 layout:
    //   [seq][len][00][a3][flag][weight u24 BE grams][... trailer]
    if (data[3] === 0xa3) {
      const w = data.readUIntBE(WEIGHT_OFFSET, WEIGHT_BYTES) / WEIGHT_DIV;
      if (w > 0 && Number.isFinite(w)) {
        this.cachedWeight = w;
        this.cachedImpedance = this.parseImpedance(data);
        this.final = true;
      }
    }

    if (this.final && this.cachedWeight > 0) {
      return { weight: this.cachedWeight, impedance: this.cachedImpedance };
    }
    return null;
  }

  /**
   * Ohm value from an A3 result frame, or 0 when the scale did not measure one.
   * Returning 0 is the documented "no impedance" signal to the BIA fallback.
   */
  private parseImpedance(data: Buffer): number {
    if (data.length < IMPEDANCE_OFFSET + IMPEDANCE_BYTES) return 0;

    const ohm = data.readUIntBE(IMPEDANCE_OFFSET, IMPEDANCE_BYTES);
    if (ohm === 0) return 0; // weighed, but no bioimpedance circuit

    if (ohm < IMPEDANCE_MIN_OHM || ohm > IMPEDANCE_MAX_OHM) {
      bleLog.debug(
        `Robi S9: impedance ${ohm} ohm outside ${IMPEDANCE_MIN_OHM}-${IMPEDANCE_MAX_OHM}, ignoring`,
      );
      return 0;
    }

    return ohm;
  }

  /** Legacy single-char path (unused in multi-char mode, kept for the interface). */
  parseNotification(data: Buffer): ScaleReading | null {
    return this.parseCharNotification(CHR_FFB2, data);
  }

  isComplete(reading: ScaleReading): boolean {
    return reading.weight > 0 && this.final;
  }

  computeMetrics(reading: ScaleReading, profile: UserProfile): BodyComposition {
    // Body composition via BIA from weight + impedance; the vendor's own
    // body-comp frames are scrambled and not decoded.
    return buildPayload(reading.weight, reading.impedance, {}, profile);
  }
}
