import { describe, expect, it, vi } from 'vitest';
import { ShippingService } from './shipping.service.js';

const areas = [
  {
    id: 'a',
    name: 'Setia Budi, Jakarta Selatan, DKI Jakarta. 12950',
    postal_code: 12950,
    administrative_division_level_2_name: 'Jakarta Selatan',
    administrative_division_level_3_name: 'Setia Budi',
  },
];

const setup = (result = areas) =>
  new ShippingService({} as never, { searchAreas: vi.fn(async () => result) } as never, {} as never);

describe('ShippingService delivery channels', () => {
  const origin = { contactName: 'Sender', phone: '0812', address: 'Jl. Test', postalCode: '40163' };
  const line = { product: { name: 'Tee', price: 100, weightGram: 500 }, quantity: 1, discountPct: 0 };
  const zone = { id: 'z', name: 'Asia', baseRateCents: 500, perKgRateCents: 100, etaText: '7 days' };

  const channels = () => {
    const biteship = { rates: vi.fn(async () => []), searchAreas: vi.fn() };
    const prisma = {
      storeOrigin: { findUnique: vi.fn(async () => origin) },
      shippingZone: { findMany: vi.fn(async () => [zone]) },
    };
    return {
      biteship,
      prisma,
      service: new ShippingService(prisma as never, biteship as never, {} as never),
    };
  };

  it('quotes Indonesia through Biteship from the saved origin', async () => {
    const { service, biteship, prisma } = channels();
    await service.quote({ country_code: 'ID', postal_code: '12950' }, [line] as never);
    expect(biteship.rates).toHaveBeenCalledWith(origin, expect.anything(), expect.anything());
    expect(prisma.shippingZone.findMany).not.toHaveBeenCalled();
  });

  it('never calls Biteship for other countries', async () => {
    const { service, biteship } = channels();
    const rates = await service.quote({ country_code: 'SG', postal_code: '018989' }, [line] as never);
    expect(biteship.rates).not.toHaveBeenCalled();
    expect(rates[0]).toMatchObject({ courier_code: 'INTL', currency: 'USD', price: 600 });
  });

  it('refuses a domestic quote until the sender address is saved', async () => {
    const { service, prisma } = channels();
    prisma.storeOrigin.findUnique.mockResolvedValue(null as never);
    await expect(
      service.quote({ country_code: 'ID', postal_code: '12950' }, [line] as never),
    ).rejects.toThrow('Shipping origin is not set yet');
  });
});

describe('ShippingService.assertDomesticAddress', () => {
  const address = { postal_code: '12950', city: 'KOTA JAKARTA SELATAN', district: 'SETIA BUDI' };

  it('accepts a postal code inside the chosen region', async () => {
    await expect(setup().assertDomesticAddress(address)).resolves.toBeUndefined();
  });

  it('rejects a postal code Biteship does not know', async () => {
    await expect(setup([]).assertDomesticAddress(address)).rejects.toThrow('Postal code not found');
  });

  it('rejects a postal code from another city', async () => {
    await expect(
      setup().assertDomesticAddress({ ...address, city: 'KOTA BANDUNG', district: 'SUMUR BANDUNG' }),
    ).rejects.toThrow('does not match');
  });

  it('accepts a differently spelled kecamatan when the city matches', async () => {
    await expect(
      setup().assertDomesticAddress({ ...address, district: 'SETIABUDI RAYA' }),
    ).resolves.toBeUndefined();
  });

  it('accepts a differently spelled city when the kecamatan matches', async () => {
    await expect(
      setup().assertDomesticAddress({ ...address, city: 'KOTA ADM. JAKSEL' }),
    ).resolves.toBeUndefined();
  });

  it('ignores punctuation in region names', async () => {
    const baubau = [{ ...areas[0], administrative_division_level_2_name: 'Bau-Bau' }];
    await expect(
      setup(baubau).assertDomesticAddress({ ...address, city: 'KOTA BAUBAU', district: 'WOLIO' }),
    ).resolves.toBeUndefined();
  });
});

describe('ShippingService international zone pricing', () => {
  const tee = { product: { name: 'Tee', price: 100, weightGram: 300 }, quantity: 1, discountPct: 0 };
  const hoodie = { product: { name: 'Hoodie', price: 300, weightGram: 800 }, quantity: 1, discountPct: 0 };
  const perItem = { id: 'item', name: 'US flat', rateMode: 'PER_ITEM', baseRateCents: 2500, perKgRateCents: 1500, etaText: '7-14 days' };
  const perKg = { id: 'kg', name: 'US weight', rateMode: 'PER_KG', baseRateCents: 2500, perKgRateCents: 1500, etaText: '7-14 days' };

  const quote = (zones: object[], lines: object[]) => {
    const prisma = { shippingZone: { findMany: vi.fn(async () => zones) } };
    const service = new ShippingService(prisma as never, {} as never, {} as never);
    return service.quote({ country_code: 'US', postal_code: '10001' }, lines as never);
  };

  it('charges the first item price for a single item', async () => {
    const [rate] = await quote([perItem], [tee]);
    expect(rate).toMatchObject({ price: 2500, description: '1 item' });
  });

  it('adds the extra price for every additional item, counting quantities', async () => {
    // 2 tees + 1 hoodie = 3 items: 25 + 15 + 15
    const [rate] = await quote([perItem], [{ ...tee, quantity: 2 }, hoodie]);
    expect(rate).toMatchObject({ price: 5500, description: '3 items' });
  });

  it('keeps per-kg zones on weight (1.4 kg counts as 2 kg)', async () => {
    const [rate] = await quote([perKg], [{ ...tee, quantity: 2 }, hoodie]);
    expect(rate).toMatchObject({ price: 2500 + 1500 * 2, description: '2 kg' });
  });

  it('treats zones saved before rate modes as per kg', async () => {
    const legacy = { ...perKg, rateMode: undefined };
    const [rate] = await quote([legacy], [tee]);
    expect(rate.price).toBe(4000);
  });

  it('lists the cheapest option first by the computed price', async () => {
    // 3 items: per item = 5500, per kg (0.9 kg -> 1 kg) = 4000
    const rates = await quote([perItem, perKg], [{ ...tee, quantity: 3 }]);
    expect(rates.map((r) => r.courier_service_code)).toEqual(['kg', 'item']);
  });
});

describe('ShippingService zone admin', () => {
  const stored = { id: 'z', rateMode: 'PER_KG', baseRateCents: 2500, perKgRateCents: 1500, deletedAt: null };
  const admin = () => {
    const prisma = {
      shippingZone: {
        findFirst: vi.fn(async () => stored),
        create: vi.fn(async (args: { data: object }) => args.data),
        update: vi.fn(async (args: { data: object }) => args.data),
      },
    };
    return { prisma, service: new ShippingService(prisma as never, {} as never, {} as never) };
  };
  const base = { name: 'US', countries: ['US'], base_rate_cents: 2500, per_kg_rate_cents: 1500, eta_text: '7 days' };

  it('creates per-kg zones when no mode is sent', async () => {
    const { service, prisma } = admin();
    await service.createZone(base as never);
    expect(prisma.shippingZone.create.mock.calls[0][0].data).toMatchObject({ rateMode: 'PER_KG' });
  });

  it('creates per-item zones', async () => {
    const { service, prisma } = admin();
    await service.createZone({ ...base, rate_mode: 'PER_ITEM' } as never);
    expect(prisma.shippingZone.create.mock.calls[0][0].data).toMatchObject({ rateMode: 'PER_ITEM' });
  });

  it('keeps the mode on a partial update without rate_mode', async () => {
    const { service, prisma } = admin();
    await service.updateZone('z', { base_rate_cents: 3000 } as never);
    expect(prisma.shippingZone.update.mock.calls[0][0].data).toMatchObject({ rateMode: undefined, baseRateCents: 3000 });
  });

  it('refuses a mode switch that does not restate both prices', async () => {
    const { service, prisma } = admin();
    await expect(service.updateZone('z', { rate_mode: 'PER_ITEM' } as never)).rejects.toThrow('Send both prices');
    await expect(
      service.updateZone('z', { rate_mode: 'PER_ITEM', base_rate_cents: 2500 } as never),
    ).rejects.toThrow('Send both prices');
    await expect(
      service.updateZone('z', { rate_mode: 'PER_ITEM', base_rate_cents: null, per_kg_rate_cents: 1500 } as never),
    ).rejects.toThrow('Send both prices');
    expect(prisma.shippingZone.update).not.toHaveBeenCalled();
  });

  it('accepts a mode switch with both prices', async () => {
    const { service, prisma } = admin();
    await service.updateZone('z', { rate_mode: 'PER_ITEM', base_rate_cents: 2500, per_kg_rate_cents: 1500 } as never);
    expect(prisma.shippingZone.update.mock.calls[0][0].data).toMatchObject({ rateMode: 'PER_ITEM' });
  });

  it('allows resending the current mode alone', async () => {
    const { service } = admin();
    await expect(service.updateZone('z', { rate_mode: 'PER_KG' } as never)).resolves.toBeDefined();
  });
});
