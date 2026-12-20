import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { CreateShippingZoneDto, UpdateShippingZoneDto } from './shipping.dto.js';

const base = { name: 'US', countries: ['US'], base_rate_cents: 2500, per_kg_rate_cents: 1500, eta_text: '7 days' };
const errorsOf = async (cls: new () => object, body: object) =>
  (await validate(plainToInstance(cls, body))).map((e) => e.property);

describe('Shipping zone DTO rate_mode', () => {
  it('is optional on create', async () => {
    expect(await errorsOf(CreateShippingZoneDto, base)).toEqual([]);
  });

  it('accepts both modes', async () => {
    expect(await errorsOf(CreateShippingZoneDto, { ...base, rate_mode: 'PER_ITEM' })).toEqual([]);
    expect(await errorsOf(UpdateShippingZoneDto, { rate_mode: 'PER_KG' })).toEqual([]);
  });

  it('refuses null and unknown modes', async () => {
    expect(await errorsOf(CreateShippingZoneDto, { ...base, rate_mode: null })).toEqual(['rate_mode']);
    expect(await errorsOf(UpdateShippingZoneDto, { rate_mode: null })).toEqual(['rate_mode']);
    expect(await errorsOf(UpdateShippingZoneDto, { rate_mode: 'PER_BOX' })).toEqual(['rate_mode']);
  });
});
