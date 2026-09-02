import { describe, it, expect, vi } from 'vitest';
import { RobiS9Adapter } from '../../src/scales/robi-s9.js';
import { adapters } from '../../src/scales/index.js';
import { uuid16 } from '../../src/scales/body-comp-helpers.js';
import type { ConnectionContext } from '../../src/interfaces/scale-adapter.js';
import { mockPeripheral, defaultProfile } from '../helpers/scale-test-utils.js';

function makeAdapter() {
  return new RobiS9Adapter();
}

describe('RobiS9Adapter', () => {
  describe('matches() and registry resolution (#228)', () => {
    it('matches a "Robi S9" name', () => {
      expect(makeAdapter().matches(mockPeripheral('Robi S9'))).toBe(true);
    });

    it('resolves "Robi S9" to the Robi adapter, not MGB', () => {
      const matched = adapters.find((a) => a.matches(mockPeripheral('Robi S9')));
      expect(matched?.name).toBe('Robi S9');
    });

    it('matches a nameless device with FFB0 + FFB3 characteristic', () => {
      const info = mockPeripheral('', [uuid16(0xffb0)], undefined, [
        uuid16(0xffb1),
        uuid16(0xffb2),
        uuid16(0xffb3),
      ]);
      expect(makeAdapter().matches(info)).toBe(true);
    });

    it('does not match an MGB scale (Swan/Icomon/YG)', () => {
      expect(makeAdapter().matches(mockPeripheral('swan123'))).toBe(false);
      expect(makeAdapter().matches(mockPeripheral('icomon'))).toBe(false);
      const mgb = adapters.find((a) => a.matches(mockPeripheral('swan123')));
      expect(mgb?.name).toBe('MGB (Swan/Icomon/YG)');
    });

    it('does not steal a nameless FFB0 device without the FFB3 result char', () => {
      const info = mockPeripheral('', [uuid16(0xffb0)], undefined, [
        uuid16(0xffb1),
        uuid16(0xffb2),
      ]);
      expect(makeAdapter().matches(info)).toBe(false);
    });
  });

  describe('onConnected() handshake', () => {
    it('replays the captured FFB1 handshake in order (seq 00..0a)', async () => {
      const writes: Buffer[] = [];
      const ctx = {
        profile: defaultProfile(),
        deviceAddress: 'AA',
        availableChars: new Set<string>(),
        write: vi.fn(async (_uuid: string, data: number[] | Buffer) => {
          writes.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        }),
        read: vi.fn(),
        subscribe: vi.fn(),
      } as unknown as ConnectionContext;

      await makeAdapter().onConnected(ctx);

      expect(writes).toHaveLength(11);
      // First frame is the B0 hello, last is B0 sub-code 02; seq increments 00..0a.
      expect(writes[0].toString('hex')).toBe('000300b000000000000000000000000000000010');
      writes.forEach((w, i) => expect(w[0]).toBe(i));
    });
  });

  describe('parseCharNotification()', () => {
    it('extracts 77.25 kg from the real A3 final frame (#248)', () => {
      const adapter = makeAdapter();
      // Reporter @vanboxel HCI/DEBUG capture, v1.18.0. Weight is 3-byte BE grams
      // at offset 5: 01 2d c2 = 77250 g = 77.25 kg.
      const a3 = Buffer.from('030800a300012dc2000000000000000000000013', 'hex');
      const reading = adapter.parseCharNotification(uuid16(0xffb3), a3);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBeCloseTo(77.25, 2);
      // Impedance offset is not yet decoded; emitted as 0 -> BIA fallback.
      expect(reading!.impedance).toBe(0);
      expect(adapter.isComplete(reading!)).toBe(true);
    });

    it('ignores A2 live frames (no final result yet)', () => {
      const adapter = makeAdapter();
      const a2 = Buffer.from('1d0700a20400012c000000000000000000000013', 'hex');
      expect(adapter.parseCharNotification(uuid16(0xffb2), a2)).toBeNull();
    });
  });

  describe('impedance in the A3 result frame', () => {
    // Layout: [seq][len][00][a3][flag][weight u24 BE g][impedance u24 BE][trailer]
    // 01 2d c2 = 77250 g; 00 02 01 = 513 ohm.
    function a3(weightHex: string, impedanceHex: string): Buffer {
      return Buffer.from(`030800a300${weightHex}${impedanceHex}0000000000000000`, 'hex');
    }

    it('reads impedance from the three bytes after the weight', () => {
      const reading = makeAdapter().parseCharNotification(uuid16(0xffb3), a3('012dc2', '000201'));
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBeCloseTo(77.25, 2);
      expect(reading!.impedance).toBe(513);
    });

    it('treats an all-zero impedance field as "not measured", not as 0 ohm', () => {
      // The scale weighs fine with no bioimpedance circuit (socks, or feet not
      // spanning both electrode pairs) and zeroes the field. 0 selects the BIA
      // fallback; surfacing it as a reading would divide by zero downstream.
      const reading = makeAdapter().parseCharNotification(uuid16(0xffb3), a3('012dc2', '000000'));
      expect(reading!.weight).toBeCloseTo(77.25, 2);
      expect(reading!.impedance).toBe(0);
    });

    it('rejects an out-of-band value rather than feeding it to the BIA model', () => {
      // 0x00ffff = 65535 ohm — a mis-framed notification, not a body.
      const reading = makeAdapter().parseCharNotification(uuid16(0xffb3), a3('012dc2', '00ffff'));
      expect(reading!.weight).toBeCloseTo(77.25, 2);
      expect(reading!.impedance).toBe(0);
    });

    it('accepts the ends of the plausible range and nothing past them', () => {
      const at = (hex: string) =>
        makeAdapter().parseCharNotification(uuid16(0xffb3), a3('012dc2', hex))!.impedance;
      expect(at('000096')).toBe(150); // lower bound, accepted
      expect(at('000095')).toBe(0); // one below, rejected
      expect(at('0004b0')).toBe(1200); // upper bound, accepted
      expect(at('0004b1')).toBe(0); // one above, rejected
    });

    it('does not read past the end of a truncated frame', () => {
      const short = Buffer.from('030800a300012dc200', 'hex');
      expect(() => makeAdapter().parseCharNotification(uuid16(0xffb3), short)).not.toThrow();
    });
  });
});
