import { describe, expect, it, vi } from 'vitest';
import { OrderStatus, ProductAvailability } from '../generated/prisma/enums.js';
import { ShippingService } from '../shipping/shipping.service.js';
import { MANUAL_STATUS, OrdersService } from './orders.service.js';
import { paymentMode, StoreSettingsService, transferAccounts, whatsappNumber } from '../store/store-config.js';
import { assertFile } from '../uploads/uploads.controller.js';

const MANUAL_ENV: Record<string, string> = {
  PAYMENT_MODE: 'manual',
  SHIPPING_MODE: 'manual',
  MANUAL_PAYMENT_ACCOUNTS: 'BCA|123|ONLYDEATH|IDR;PayPal|pay@od.test|ONLYDEATH|USD',
  MANUAL_PAYMENT_WINDOW_HOURS: '24',
  STORE_EMAIL: 'store@od.test',
  STORE_PHONE: '0812 3456 7890',
};

const configOf = (env: Record<string, string> = MANUAL_ENV) =>
  ({ get: vi.fn((key: string) => env[key]), getOrThrow: vi.fn(() => 'http://fe') }) as never;

const HOUR = 60 * 60 * 1000;

/** Admin settings saved in the database (null = nothing saved, env applies). */
const settingsOf = (saved: Record<string, unknown> | null = null, env = MANUAL_ENV) =>
  new StoreSettingsService(
    { storeSetting: { findUnique: vi.fn(async () => saved) } } as never,
    configOf(env),
  );

/** One manual-transfer order behind a Prisma stand-in that honours the row lock calls. */
const manualSetup = (
  overrides: { status?: OrderStatus; proof?: string; dueIn?: number; saved?: Record<string, unknown> } = {},
) => {
  const order = {
    id: '00000000-0000-0000-0000-000000000001',
    orderNo: 'OD-1',
    status: overrides.status ?? OrderStatus.PENDING_PAYMENT,
    customerName: 'Buyer',
    customerEmail: 'buyer@example.com',
    currency: 'IDR',
    countryCode: 'ID',
    shippingType: 'DOMESTIC',
    courierName: 'JNE REG',
    subtotal: 100,
    discountTotal: 0,
    shippingCost: 10,
    total: 110,
    chargeTotal: 110,
    exchangeRate: 1,
    createdAt: new Date(Date.now() - 30 * HOUR),
    paymentDueAt: new Date(Date.now() + (overrides.dueIn ?? -HOUR)) as Date | null,
    paidAt: null as Date | null,
    items: [] as unknown[],
    logs: [] as unknown[],
    payment: {
      gateway: 'manual',
      gatewayRef: null,
      transactionStatus: overrides.proof ?? MANUAL_STATUS.AWAITING,
      proofUrl: null as string | null,
      reviewNote: null as string | null,
      instructions: { accounts: [{ provider: 'BCA', number: '123', holder: 'OD', currency: 'IDR', amount: 110 }] },
    } as Record<string, unknown>,
  };
  const logs: { status: OrderStatus; note: string }[] = [];
  let stock = 5;
  const snapshot = () => ({ ...order, payment: { ...order.payment } });

  const client = {
    $queryRaw: vi.fn(async () => []),
    order: {
      findUnique: vi.fn(async () => snapshot()),
      findFirst: vi.fn(async () => snapshot()),
      findMany: vi.fn(async () => [snapshot()]),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const { logs: log, ...rest } = data as { logs?: { create: { status: OrderStatus; note: string } } };
        Object.assign(order, rest);
        if (log) logs.push(log.create);
        return snapshot();
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { status?: OrderStatus }; data: object }) => {
        if (where.status && where.status !== order.status) return { count: 0 };
        Object.assign(order, data);
        return { count: 1 };
      }),
    },
    payment: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(order.payment, data)),
    },
    orderStatusLog: { create: vi.fn(async ({ data }: { data: { status: OrderStatus; note: string } }) => logs.push(data)) },
    orderItem: {
      findMany: vi.fn(async () => [{ availability: ProductAvailability.READY, productId: 'p-1', sizeId: null, quantity: 2 }]),
    },
    product: {
      update: vi.fn(async ({ data }: { data: { stock: { increment: number } } }) => {
        stock += data.stock.increment;
      }),
      findMany: vi.fn(async () => []),
    },
    productSize: { updateMany: vi.fn() },
  };
  const prisma = { ...client, $transaction: vi.fn(async (fn: (tx: typeof client) => unknown) => fn(client)) };
  const mail = { sendInBackground: vi.fn() };
  const imagekit = { upload: vi.fn(async () => ({ url: 'https://ik.test/proof.jpg' })) };
  const gateway = { name: 'mayar', getStatus: vi.fn(), close: vi.fn() };
  const biteship = { createOrder: vi.fn() };
  const service = new OrdersService(
    prisma as never,
    { getOrigin: vi.fn(async () => null) } as never,
    biteship as never,
    { current: gateway, get: () => gateway } as never,
    {} as never,
    mail as never,
    configOf(),
    imagekit as never,
    settingsOf(overrides.saved ?? null),
  );
  return { service, order, logs, mail, imagekit, gateway, biteship, prisma, stock: () => stock };
};

const buyer = { order_no: 'od-1', email: 'Buyer@example.com' };
const file = { buffer: Buffer.from('x'), mimetype: 'image/jpeg', originalname: 'r.jpg' } as Express.Multer.File;

describe('manual checkout', () => {
  const line = {
    product: {
      id: 'p-1',
      name: 'Tee',
      price: 200000,
      priceUsdCents: 2000,
      weightGram: 300,
      availability: ProductAvailability.PRE_ORDER,
      images: [],
    },
    size: null,
    quantity: 1,
    discountPct: 0,
  };
  const checkoutSetup = (env = MANUAL_ENV, saved: Record<string, unknown> | null = null) => {
    const fx = { usdToIdr: vi.fn(async () => 16000), centsToIdr: (c: number, r: number) => Math.round((c / 100) * r) };
    const shipping = new ShippingService({} as never, {} as never, fx as never);
    vi.spyOn(shipping, 'resolveCart').mockResolvedValue([line] as never);
    vi.spyOn(shipping, 'assertDomesticAddress').mockResolvedValue();
    vi.spyOn(shipping, 'quote').mockResolvedValue([
      { courier_code: 'C', courier_service_code: 'S', courier_name: 'C', courier_service_name: 'S', price: 1000 } as never,
    ]);
    const create = vi.fn(async ({ data }: { data: Record<string, any> }) => ({
      ...data,
      id: 'order-1',
      items: data.items.create.map((i: object) => ({ ...i, id: 'item-1' })),
    }));
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({ order: { create } })),
      payment: { create: vi.fn() },
    };
    const gateway = { name: 'mayar', createPayment: vi.fn() };
    const mail = { sendInBackground: vi.fn() };
    const service = new OrdersService(
      prisma as never,
      shipping,
      {} as never,
      { current: gateway } as never,
      fx as never,
      mail as never,
      configOf(env),
      {} as never,
      settingsOf(saved, env),
    );
    return { service, create, gateway, mail, prisma };
  };
  const base = {
    customer_name: 'Test',
    customer_email: 'test@example.com',
    address: 'Jl. Contoh 123',
    city: 'Bandung',
    state: 'Jawa Barat',
    district: 'Coblong',
    sub_district: 'Dago',
    postal_code: '40135',
    courier_code: 'C',
    courier_service: 'S',
    items: [],
  };
  const domestic = { ...base, country_code: 'ID', currency: 'IDR', customer_phone: '081234567890' };
  const abroad = { ...base, country_code: 'SG', currency: 'USD', customer_phone: '+65 8123 4567' };

  it('creates the transfer payment with the order and never calls a gateway', async () => {
    const { service, create, gateway, prisma, mail } = checkoutSetup();

    await expect(service.checkout(domestic as never)).resolves.toMatchObject({
      payment_url: null,
      payment_mode: 'manual',
    });

    const data = create.mock.calls[0][0].data;
    expect(data.payment.create).toMatchObject({
      gateway: 'manual',
      grossAmount: 201000,
      transactionStatus: MANUAL_STATUS.AWAITING,
      instructions: { accounts: [expect.objectContaining({ provider: 'BCA', currency: 'IDR', amount: 201000 })] },
    });
    // Indonesian orders are not offered the USD account
    expect(data.payment.create.instructions.accounts).toHaveLength(1);
    expect(data.paymentDueAt.getTime() - Date.now()).toBeGreaterThan(23 * HOUR);
    expect(gateway.createPayment).not.toHaveBeenCalled();
    expect(prisma.payment.create).not.toHaveBeenCalled();
    expect(mail.sendInBackground.mock.calls[0][3]).toMatchObject({ manual: true });
  });

  it('offers buyers abroad USD accounts the order total and IDR accounts the converted charge', async () => {
    const { service, create } = checkoutSetup();
    await service.checkout(abroad as never);

    const { accounts } = create.mock.calls[0][0].data.payment.create.instructions;
    expect(accounts).toEqual([
      expect.objectContaining({ provider: 'BCA', currency: 'IDR', amount: 320000 + 160000 }),
      expect.objectContaining({ provider: 'PayPal', currency: 'USD', amount: 2000 + 1000 }),
    ]);
  });

  it('refuses checkout before taking stock when no account fits the order', async () => {
    const { service, prisma } = checkoutSetup({ ...MANUAL_ENV, MANUAL_PAYMENT_ACCOUNTS: 'PayPal|x|y|USD' });
    await expect(service.checkout(domestic as never)).rejects.toThrow('not set up');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('offers the accounts saved in admin settings over the env ones', async () => {
    const { service, create, mail } = checkoutSetup(MANUAL_ENV, {
      whatsapp: '628999',
      contactEmail: null,
      notifyEmail: null,
      transferAccounts: [{ provider: 'Mandiri', number: '999', holder: 'OD', currency: 'IDR' }],
    });
    await service.checkout(domestic as never);

    expect(create.mock.calls[0][0].data.payment.create.instructions.accounts).toEqual([
      expect.objectContaining({ provider: 'Mandiri', number: '999' }),
    ]);
    expect(mail.sendInBackground.mock.calls[0][3]).toMatchObject({
      whatsappUrl: 'https://wa.me/628999',
      storeEmail: 'store@od.test',
    });
  });

  it('keeps using the payment gateway in production mode', async () => {
    const { service, gateway, create } = checkoutSetup({ PAYMENT_MODE: 'production' });
    gateway.createPayment.mockResolvedValue({ ref: 'r', paymentUrl: 'https://pay' });

    await expect(service.checkout(domestic as never)).resolves.toMatchObject({ payment_url: 'https://pay' });
    expect(create.mock.calls[0][0].data.payment).toBeUndefined();
  });
});

describe('payment proof', () => {
  it('stores the receipt, logs it and tells the admins', async () => {
    const { service, order, logs, mail, imagekit } = manualSetup({ dueIn: HOUR });

    await service.submitPaymentProof({ ...buyer, note: 'BCA 10:00' }, file);

    expect(imagekit.upload).toHaveBeenCalledWith(file);
    expect(order.payment).toMatchObject({
      proofUrl: 'https://ik.test/proof.jpg',
      proofNote: 'BCA 10:00',
      transactionStatus: MANUAL_STATUS.SUBMITTED,
    });
    expect(logs).toEqual([expect.objectContaining({ note: 'Payment proof submitted' })]);
    await vi.waitFor(() => expect(mail.sendInBackground.mock.calls[0][0]).toBe('store@od.test'));
  });

  it('tells the admin email saved in settings', async () => {
    const { service, mail } = manualSetup({
      dueIn: HOUR,
      saved: { whatsapp: null, contactEmail: null, notifyEmail: 'admin@onlydeathrecords.com', transferAccounts: [] },
    });
    await service.submitPaymentProof(buyer, file);
    await vi.waitFor(() =>
      expect(mail.sendInBackground.mock.calls[0][0]).toBe('admin@onlydeathrecords.com'),
    );
  });

  it('refuses a receipt for an order that is no longer waiting for payment', async () => {
    const { service, imagekit } = manualSetup({ status: OrderStatus.EXPIRED });
    await expect(service.submitPaymentProof(buyer, file)).rejects.toThrow('expired');
    expect(imagekit.upload).not.toHaveBeenCalled();
  });

  it('refuses a receipt for gateway orders', async () => {
    const { service, order } = manualSetup();
    order.payment.gateway = 'mayar';
    await expect(service.submitPaymentProof(buyer, file)).rejects.toThrow('not paid by manual transfer');
  });

  it('refuses a first receipt after the deadline', async () => {
    const { service, prisma } = manualSetup({ dueIn: -HOUR });
    await expect(service.submitPaymentProof(buyer, file)).rejects.toThrow('deadline has passed');
    expect(prisma.payment.update).not.toHaveBeenCalled();
  });

  it('re-checks the order under the row lock after uploading', async () => {
    const { service, prisma, order } = manualSetup({ dueIn: HOUR });
    prisma.$queryRaw.mockImplementation(async () => {
      order.status = OrderStatus.EXPIRED;
      return [];
    });
    await expect(service.submitPaymentProof(buyer, file)).rejects.toThrow('expired');
    expect(prisma.payment.update).not.toHaveBeenCalled();
  });
});

describe('admin review', () => {
  it('approves a transfer, marks the order paid and sends the invoice', async () => {
    const { service, order, logs, mail } = manualSetup({ proof: MANUAL_STATUS.SUBMITTED });

    await service.approvePayment(order.id, { reference: 'MUT-9' }, 'admin@od.test');

    expect(order.status).toBe(OrderStatus.PAID);
    expect(order.paymentDueAt).toBeNull();
    expect(order.payment).toMatchObject({
      transactionStatus: MANUAL_STATUS.APPROVED,
      paymentType: 'manual_transfer',
      transactionId: 'MUT-9',
    });
    expect(logs).toEqual([expect.objectContaining({ status: OrderStatus.PAID, note: 'Transfer verified, ref. MUT-9' })]);
    expect(mail.sendInBackground).toHaveBeenCalledWith(
      'buyer@example.com',
      'Invoice OD-1',
      'invoice',
      expect.objectContaining({ paymentMethod: 'Manual Transfer' }),
    );
  });

  it('approves without an uploaded receipt, for proofs sent by WhatsApp or email', async () => {
    const { service, order } = manualSetup();
    await service.approvePayment(order.id, {}, 'admin');
    expect(order.status).toBe(OrderStatus.PAID);
  });

  it('refuses a decision on a receipt the buyer has since replaced', async () => {
    const { service, order } = manualSetup({ proof: MANUAL_STATUS.SUBMITTED });
    order.payment.proofUrl = 'https://ik.test/new.jpg';

    await expect(
      service.approvePayment(order.id, { seen_proof_url: 'https://ik.test/old.jpg' }, 'admin'),
    ).rejects.toThrow('new receipt');
    await expect(
      service.declinePayment(order.id, 'Wrong amount', 'admin', 'https://ik.test/old.jpg'),
    ).rejects.toThrow('new receipt');
    expect(order.status).toBe(OrderStatus.PENDING_PAYMENT);
  });

  it('cannot approve an order twice', async () => {
    const { service, order } = manualSetup({ status: OrderStatus.PAID });
    await expect(service.approvePayment(order.id, {}, 'admin')).rejects.toThrow('paid');
  });

  it('declines a receipt and gives the buyer a fresh window', async () => {
    const { service, order, mail } = manualSetup({ proof: MANUAL_STATUS.SUBMITTED, dueIn: -HOUR });

    await service.declinePayment(order.id, 'Amount does not match', 'admin');

    expect(order.status).toBe(OrderStatus.PENDING_PAYMENT);
    expect(order.payment).toMatchObject({ transactionStatus: MANUAL_STATUS.DECLINED, reviewNote: 'Amount does not match' });
    expect(order.paymentDueAt!.getTime() - Date.now()).toBeGreaterThan(23 * HOUR);
    expect(mail.sendInBackground.mock.calls[0][3].note).toContain('Amount does not match');
  });

  it('only declines a receipt that is waiting for review', async () => {
    const { service, order } = manualSetup();
    await expect(service.declinePayment(order.id, 'nope nope', 'admin')).rejects.toThrow('no payment proof');
  });
});

describe('manual expiry and cancel', () => {
  it('expires a manual order past its deadline without asking a gateway', async () => {
    const { service, order, gateway, mail, stock } = manualSetup();

    await service.expireStaleOrders();

    expect(order.status).toBe(OrderStatus.EXPIRED);
    expect(stock()).toBe(7);
    expect(gateway.getStatus).not.toHaveBeenCalled();
    expect(mail.sendInBackground.mock.calls[0][3].note).toContain('already transferred');
  });

  it('keeps an order whose receipt is waiting for review', async () => {
    const { service, order } = manualSetup({ proof: MANUAL_STATUS.SUBMITTED });
    await service.expireStaleOrders();
    expect(order.status).toBe(OrderStatus.PENDING_PAYMENT);
  });

  it('keeps an order whose deadline moved since the job read it', async () => {
    const { service, order } = manualSetup({ dueIn: HOUR });
    await service.expireStaleOrders();
    expect(order.status).toBe(OrderStatus.PENDING_PAYMENT);
  });

  it('asks for the manual deadline only when no receipt is under review', async () => {
    const { service, prisma } = manualSetup();
    await service.expireStaleOrders();
    const { where } = (prisma.order.findMany.mock.calls as unknown as [[{ where: any }]])[0][0];
    const manualRule = where.OR.find((r: any) => r.paymentDueAt?.lt);
    expect(manualRule.payment.is.OR).toEqual([
      { transactionStatus: null },
      { transactionStatus: { not: MANUAL_STATUS.SUBMITTED } },
    ]);
  });

  it('lets the buyer cancel before sending a receipt', async () => {
    const { service, order, stock } = manualSetup({ dueIn: HOUR });
    await service.cancel(buyer);
    expect(order.status).toBe(OrderStatus.CANCELLED);
    expect(stock()).toBe(7);
  });

  it('does not let the buyer cancel while a receipt is being reviewed', async () => {
    const { service, order } = manualSetup({ proof: MANUAL_STATUS.SUBMITTED, dueIn: HOUR });
    await expect(service.cancel(buyer)).rejects.toThrow('being reviewed');
    expect(order.status).toBe(OrderStatus.PENDING_PAYMENT);
  });
});

describe('manual shipping', () => {
  it('ships a domestic order by hand when Biteship is off', async () => {
    const { service, order, biteship, logs } = manualSetup({ status: OrderStatus.CONFIRMED });

    await service.ship(order.id, { courier_name: 'JNE', tracking_number: 'JNE123' }, 'admin');

    expect(biteship.createOrder).not.toHaveBeenCalled();
    expect(order).toMatchObject({ status: OrderStatus.SHIPPED, waybill: 'JNE123', courierName: 'JNE (JNE REG)' });
    expect(logs[0].note).toBe('Handed to courier, tracking no. JNE123');
  });

  it('needs the courier and tracking number', async () => {
    const { service, order } = manualSetup({ status: OrderStatus.CONFIRMED });
    await expect(service.ship(order.id, {}, 'admin')).rejects.toThrow('tracking number are required');
  });
});

describe('store config', () => {
  it('defaults to manual and refuses unknown modes', () => {
    expect(paymentMode(configOf({}))).toBe('manual');
    expect(() => paymentMode(configOf({ PAYMENT_MODE: 'live' }))).toThrow('PAYMENT_MODE');
  });

  it('parses transfer accounts and skips incomplete ones', () => {
    expect(transferAccounts(configOf({ MANUAL_PAYMENT_ACCOUNTS: 'BCA|1|A; broken|2 ;PayPal|p@x|B|usd' }))).toEqual([
      { provider: 'BCA', number: '1', holder: 'A', currency: 'IDR' },
      { provider: 'PayPal', number: 'p@x', holder: 'B', currency: 'USD' },
    ]);
  });

  it.each([
    ['0812-3456-7890', '6281234567890'],
    ['+62 812 3456 7890', '6281234567890'],
    ['+1 415 555 0100', '14155550100'],
    ['812345', null],
    ['', null],
  ])('turns %s into a WhatsApp number', (raw, expected) => {
    expect(whatsappNumber(raw)).toBe(expected);
  });
});

describe('StoreSettingsService.update', () => {
  const setupUpdate = () => {
    const upsert = vi.fn(async (_args: { update: object }) => undefined);
    const service = new StoreSettingsService(
      { storeSetting: { upsert, findUnique: vi.fn(async () => null) } } as never,
      configOf(),
    );
    return { service, upsert };
  };

  it('stores the WhatsApp number in wa.me form and emails in lower case', async () => {
    const { service, upsert } = setupUpdate();
    await service.update({ whatsapp: '0812-3456-7890', contact_email: null, notify_email: 'Admin@OnlyDeathRecords.com' });
    expect(upsert.mock.calls[0][0]).toMatchObject({
      update: { whatsapp: '6281234567890', contactEmail: null, notifyEmail: 'admin@onlydeathrecords.com' },
    });
  });

  it('refuses a WhatsApp number without a country code', async () => {
    const { service, upsert } = setupUpdate();
    await expect(
      service.update({ whatsapp: '812345678', contact_email: null, notify_email: null }),
    ).rejects.toThrow('country code');
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe('assertFile', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  it('accepts a file whose bytes match its type', () => {
    const f = { buffer: jpeg, mimetype: 'image/jpeg' } as Express.Multer.File;
    expect(assertFile(f, ['image/jpeg'], 'bad')).toBe(f);
  });

  it('refuses a file pretending to be an image', () => {
    const f = { buffer: Buffer.from('<script>'), mimetype: 'image/jpeg' } as Express.Multer.File;
    expect(() => assertFile(f, ['image/jpeg'], 'bad')).toThrow('bad');
  });
});
