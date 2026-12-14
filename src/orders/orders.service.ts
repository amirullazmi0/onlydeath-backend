import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import { MailService } from '../mail/mail.service.js';
import { ShippingService } from '../shipping/shipping.service.js';
import { BiteshipService, BiteshipWebhook } from '../shipping/biteship.service.js';
import { paginate } from '../common/dto/pagination.dto.js';
import { Currency, OrderStatus, ProductAvailability, ShippingType } from '../generated/prisma/enums.js';
import { FxService } from '../fx/fx.service.js';
import { activeDiscountPct, applyDiscount } from '../products/pricing.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { MayarWebhook } from './mayar.service.js';
import type { MidtransNotification } from './midtrans.service.js';
import { GatewayStatus, PAYMENT_WINDOW_MINUTES, PaymentGatewayName } from './payment-gateway.js';
import { PaymentGatewaysService } from './payment-gateways.service.js';
import {
  ApprovePaymentDto,
  CheckoutDto,
  ManualShipDto,
  OrderQueryDto,
  PaymentProofDto,
  TrackQueryDto,
} from './dto/order.dto.js';
import { ImageKitService } from '../uploads/uploads.controller.js';
import {
  manualPaymentWindowHours,
  paymentMode,
  shippingMode,
  StoreSettingsService,
  type TransferAccount,
} from '../store/store-config.js';

type Tx = Prisma.TransactionClient;

/** Payments made by bank transfer and checked by an admin, while the gateways are off. */
export const MANUAL_GATEWAY = 'manual';
/** transactionStatus values of a manual payment */
export const MANUAL_STATUS = {
  AWAITING: 'awaiting_transfer',
  SUBMITTED: 'proof_submitted',
  DECLINED: 'proof_declined',
  APPROVED: 'approved',
} as const;

/** Transfer accounts and amounts offered at checkout, stored on the payment. */
export interface TransferInstructions {
  accounts: {
    provider: string;
    number: string;
    holder: string;
    currency: Currency;
    /** Minor units of `currency` */
    amount: number;
  }[];
}

export const STATUS_LABEL: Record<OrderStatus, string> = {
  PENDING_PAYMENT: 'Awaiting Payment',
  PAID: 'Paid, awaiting confirmation',
  CONFIRMED: 'Confirmed, being prepared',
  SHIPPED: 'Shipped',
  DELIVERED: 'Delivered',
  REJECTED: 'Rejected',
  EXPIRED: 'Expired',
  CANCELLED: 'Cancelled',
};

/** Formats an amount in minor units of its currency (IDR rupiah / USD cents). */
export const money = (n: number, currency: Currency) =>
  currency === Currency.USD
    ? `US$${(n / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `IDR ${n.toLocaleString('en-US')}`;
const countryName = (code: string) =>
  new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code;

const MIDTRANS_LABELS: Record<string, string> = {
  manual_transfer: 'Manual Transfer',
  bank_transfer: 'Bank Transfer (VA)',
  echannel: 'Mandiri Bill',
  credit_card: 'Credit / Debit Card',
  gopay: 'GoPay',
  shopeepay: 'ShopeePay',
  cstore: 'Convenience Store',
  akulaku: 'Akulaku',
  kredivo: 'Kredivo',
};

/**
 * Human label for the payment channel a gateway reports: Midtrans payment_type
 * values ("bank_transfer") or Mayar channels ("qris", "va/bni", "ewallet/gopay").
 */
export const paymentLabel = (type?: string | null) => {
  if (!type) return 'Online Payment';
  if (MIDTRANS_LABELS[type]) return MIDTRANS_LABELS[type];
  if (type.toLowerCase() === 'mayar') return 'Mayar';
  const [group, channel] = type.toLowerCase().split(/[/_\s-]+/);
  const name = channel ? channel.toUpperCase() : '';
  switch (group) {
    case 'qris':
      return 'QRIS';
    case 'va':
      return `Bank Transfer (VA${name ? ` ${name}` : ''})`;
    case 'ewallet':
      return name ? name.charAt(0) + name.slice(1).toLowerCase() : 'E-Wallet';
    case 'outlet':
      return 'Convenience Store';
    case 'cc':
    case 'card':
    case 'credit':
    case 'creditcard':
      return 'Credit / Debit Card';
    default:
      return type.replaceAll('_', ' ');
  }
};

const detailInclude = {
  items: true,
  payment: true,
  logs: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.OrderInclude;

type OrderDetail = Prisma.OrderGetPayload<{ include: typeof detailInclude }>;

/** Two minutes past the payment window, which leaves room for late notifications. */
const STALE_ORDER_MS = (PAYMENT_WINDOW_MINUTES + 2) * 60 * 1000;
const STALE_ORDER_BATCH = 100;

/** Biteship statuses that prove the courier has the package; later ones cover a missed "picked". */
const PICKED_UP_STATUSES = ['picked', 'in_transit', 'dropping_off'];
const PICKED_UP_NOTE = 'Picked up by the courier';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly shipping: ShippingService,
    private readonly biteship: BiteshipService,
    private readonly gateways: PaymentGatewaysService,
    private readonly fx: FxService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
    private readonly imagekit: ImageKitService,
    private readonly settings: StoreSettingsService,
  ) {}

  // ---------- Buyer ----------

  async checkout(dto: CheckoutDto) {
    const isDomestic = dto.country_code === 'ID';
    // Indonesia pays in IDR; everyone else sees USD and is charged the IDR
    // equivalent (the payment gateway settles in IDR), with the rate locked here.
    const currency = isDomestic ? Currency.IDR : Currency.USD;
    // Prices differ per currency, so a mismatch means the buyer saw the wrong total
    if (dto.currency !== currency) {
      throw new BadRequestException(
        isDomestic
          ? 'Orders shipping to Indonesia are paid in IDR'
          : 'Orders shipping outside Indonesia are paid in USD',
      );
    }
    this.assertPhone(dto.customer_phone, isDomestic);

    const lines = await this.shipping.resolveCart(dto.items);
    if (isDomestic) await this.shipping.assertDomesticAddress(dto);

    // Re-quote shipping server-side so the client cannot tamper with the cost
    const rates = await this.shipping.quote(dto, lines);
    const rate = rates.find(
      (r) => r.courier_code === dto.courier_code && r.courier_service_code === dto.courier_service,
    );
    if (!rate) throw new BadRequestException('Shipping option unavailable, please reselect');

    if (!isDomestic) {
      const missing = lines.find((l) => l.product.priceUsdCents <= 0);
      if (missing) {
        throw new BadRequestException(`${missing.product.name} is not available for international orders`);
      }
    }
    const fxRate = isDomestic ? 1 : await this.fx.usdToIdr();
    type Line = (typeof lines)[number];
    const originalPrice = (l: Line) => (isDomestic ? l.product.price : l.product.priceUsdCents);
    // What the buyer pays per unit after the best active discount
    const unitPrice = (l: Line) => applyDiscount(originalPrice(l), l.discountPct);
    const toIdr = (amount: number) => (isDomestic ? amount : this.fx.centsToIdr(amount, fxRate));

    const subtotal = lines.reduce((sum, l) => sum + unitPrice(l) * l.quantity, 0);
    const discountTotal = lines.reduce(
      (sum, l) => sum + (originalPrice(l) - unitPrice(l)) * l.quantity,
      0,
    );
    // Midtrans requires item_details to sum exactly to gross_amount, so the IDR
    // charge is built from per-unit converted prices rather than converting the total.
    const chargeShipping = toIdr(rate.price);
    const chargeTotal =
      lines.reduce((sum, l) => sum + toIdr(unitPrice(l)) * l.quantity, 0) + chargeShipping;
    const orderNo = this.generateOrderNo();
    const total = subtotal + rate.price;

    const manual = paymentMode(this.config) === 'manual';
    const settings = manual ? await this.settings.get() : null;
    const instructions = settings
      ? this.transferInstructions(settings.accounts, currency, total, chargeTotal)
      : null;
    const paymentDueAt = manual
      ? new Date(Date.now() + manualPaymentWindowHours(this.config) * 60 * 60 * 1000)
      : null;

    const order = await this.prisma.$transaction(async (tx) => {
      for (const { product, size, quantity } of lines) {
        if (product.availability !== ProductAvailability.READY) continue;
        // Conditional decrements guard against two buyers taking the last unit
        if (size) {
          const { count } = await tx.productSize.updateMany({
            where: { id: size.id, stock: { gte: quantity } },
            data: { stock: { decrement: quantity } },
          });
          if (count === 0) throw new ConflictException(`${product.name} (${size.label}) just sold out`);
        }
        const { count } = await tx.product.updateMany({
          where: { id: product.id, stock: { gte: quantity } },
          data: { stock: { decrement: quantity } },
        });
        if (count === 0) throw new ConflictException(`${product.name} just sold out`);
      }

      return tx.order.create({
        data: {
          orderNo,
          customerName: dto.customer_name,
          customerEmail: dto.customer_email.toLowerCase(),
          customerPhone: dto.customer_phone,
          shippingType: isDomestic ? ShippingType.DOMESTIC : ShippingType.INTERNATIONAL,
          countryCode: dto.country_code,
          address: dto.address,
          city: dto.city,
          state: dto.state,
          district: dto.district,
          subDistrict: dto.sub_district,
          areaId: isDomestic ? (dto.area_id ?? null) : null,
          postalCode: dto.postal_code,
          note: dto.note,
          courierCode: rate.courier_code,
          courierService: rate.courier_service_code,
          courierName: isDomestic
            ? `${rate.courier_name} ${rate.courier_service_name}`
            : `${rate.courier_name} (${rate.duration})`,
          currency,
          subtotal,
          shippingCost: rate.price,
          total,
          paymentDueAt,
          exchangeRate: fxRate,
          discountTotal,
          chargeShipping,
          chargeTotal,
          items: {
            create: lines.map((line) => ({
              productId: line.product.id,
              sizeId: line.size?.id,
              sizeLabel: line.size?.label,
              name: line.product.name,
              imageUrl: line.product.images[0]?.url,
              price: unitPrice(line),
              originalPrice: originalPrice(line),
              discountPct: line.discountPct,
              quantity: line.quantity,
              weightGram: line.product.weightGram,
              availability: line.product.availability,
            })),
          },
          logs: { create: { status: OrderStatus.PENDING_PAYMENT, note: 'Order placed' } },
          // Created with the order so a crash cannot leave it without a way to pay
          ...(instructions && {
            payment: {
              create: {
                gateway: MANUAL_GATEWAY,
                grossAmount: chargeTotal,
                transactionStatus: MANUAL_STATUS.AWAITING,
                instructions: instructions as unknown as Prisma.InputJsonValue,
              },
            },
          }),
        },
        include: { items: true },
      });
    });

    if (settings && instructions) {
      this.sendPaymentRequest(order, { instructions, whatsapp: settings.whatsapp, email: settings.contactEmail });
      return { order_no: orderNo, payment_url: null, payment_mode: 'manual' as const };
    }

    try {
      const gateway = this.gateways.current;
      const payment = await gateway.createPayment({
        orderNo,
        amount: order.chargeTotal,
        items: [
          ...order.items.map((i) => ({
            id: i.sizeId ?? i.productId ?? i.id,
            name: i.sizeLabel ? `${i.name} (${i.sizeLabel})` : i.name,
            price: toIdr(i.price),
            quantity: i.quantity,
          })),
          { id: 'SHIPPING', name: `Shipping ${order.courierName}`, price: order.chargeShipping, quantity: 1 },
        ],
        customer: { name: order.customerName, email: order.customerEmail, phone: order.customerPhone },
        // VA, QRIS and e-wallets need an Indonesian account; cards work from anywhere
        cardOnly: !isDomestic,
      });

      await this.prisma.payment.create({
        data: {
          orderId: order.id,
          gateway: gateway.name,
          gatewayRef: payment.ref,
          redirectUrl: payment.paymentUrl,
          grossAmount: order.chargeTotal,
        },
      });
      this.sendPaymentRequest(order);

      return { order_no: orderNo, payment_url: payment.paymentUrl, payment_mode: 'production' as const };
    } catch (err) {
      await this.prisma.$transaction((tx) =>
        this.closeUnpaid(tx, order.id, OrderStatus.CANCELLED, 'Payment could not be created'),
      );
      throw err;
    }
  }

  private async findForBuyer({ order_no, email }: TrackQueryDto) {
    const order = await this.prisma.order.findFirst({
      where: { orderNo: order_no.trim().toUpperCase(), customerEmail: email.toLowerCase() },
      include: detailInclude,
    });
    if (!order) throw new NotFoundException('Order not found, check the order number and email');
    return order;
  }

  /**
   * Buyer cancels an unpaid order, also how they switch payment method. The
   * gateway is asked first because a payment may have landed before its
   * webhook; otherwise the payment is closed so it cannot take money for an
   * order that no longer holds stock.
   */
  async cancel(dto: TrackQueryDto) {
    const order = await this.findForBuyer(dto);
    this.assertStatus(order.status, [OrderStatus.PENDING_PAYMENT]);

    if (order.payment?.gateway === MANUAL_GATEWAY) {
      const result = await this.closeManual(order.id, OrderStatus.CANCELLED, 'Cancelled by buyer');
      if (result === 'under_review') {
        throw new ConflictException(
          'Your payment proof is being reviewed. Message us in the chat or on WhatsApp to cancel.',
        );
      }
      if (result === 'closed') {
        this.notifyStatus(
          { ...order, status: OrderStatus.CANCELLED },
          'Your order has been cancelled. If you already transferred, message us in the chat or on WhatsApp and we will refund you.',
        );
      }
      return { order_no: order.orderNo, cart_items: await this.toCartItems(order) };
    }

    if (order.payment?.gatewayRef) {
      const gateway = this.gateways.get(order.payment.gateway);
      const status = await gateway.getStatus(order.payment.gatewayRef);
      if (status?.outcome === 'PAID') {
        await this.applyPaymentStatus(order.id, status);
        throw new ConflictException('This order has already been paid');
      }
      if (status?.outcome === 'PENDING') await gateway.close(order.payment.gatewayRef);
    }

    await this.prisma.$transaction((tx) =>
      this.closeUnpaid(tx, order.id, OrderStatus.CANCELLED, 'Cancelled by buyer'),
    );
    this.notifyStatus(
      { ...order, status: OrderStatus.CANCELLED },
      'Your order has been cancelled and no payment was taken. You can place a new order anytime.',
    );
    return { order_no: order.orderNo, cart_items: await this.toCartItems(order) };
  }

  /** Puts a cancelled order back in the guest cart, at today's prices and stock. */
  private async toCartItems(order: OrderDetail) {
    const productIds = order.items.flatMap((i) => i.productId ?? []);
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds }, deletedAt: null, isActive: true },
      include: { images: { orderBy: { sort: 'asc' }, take: 1 }, sizes: true, discounts: true },
    });

    return order.items.flatMap((item) => {
      const product = products.find((p) => p.id === item.productId);
      const size = product?.sizes.find((s) => s.id === item.sizeId);
      if (!product || (item.sizeId && !size)) return [];
      const ready = product.availability === ProductAvailability.READY;
      const stock = ready ? (size?.stock ?? product.stock) : undefined;
      if (stock === 0) return [];
      return [
        {
          product_id: product.id,
          size_id: size?.id,
          size_label: size?.label,
          slug: product.slug,
          name: product.name,
          image_url: product.images[0]?.url,
          price: product.price,
          price_usd_cents: product.priceUsdCents,
          discount_pct: activeDiscountPct(product.discounts),
          availability: product.availability,
          stock,
          quantity: item.quantity,
        },
      ];
    });
  }

  async track(dto: TrackQueryDto) {
    const order = await this.findForBuyer(dto);

    let tracking: Awaited<ReturnType<BiteshipService['tracking']>> | null = null;
    if (order.trackingId) {
      tracking = await this.biteship.tracking(order.trackingId).catch(() => null);
    }

    return {
      order_no: order.orderNo,
      status: order.status,
      status_label: STATUS_LABEL[order.status],
      shipping_type: order.shippingType,
      customer_name: order.customerName,
      customer_email: order.customerEmail,
      customer_phone: order.customerPhone,
      paid_at: order.paidAt,
      payment_method: order.payment?.paymentType ? paymentLabel(order.payment.paymentType) : null,
      exchange_rate: order.exchangeRate.toString(),
      store: await this.storeInfo(),
      address: order.address,
      city: order.city,
      state: order.state,
      district: order.district,
      sub_district: order.subDistrict,
      area_name: order.areaName,
      postal_code: order.postalCode,
      country_code: order.countryCode,
      country_name: countryName(order.countryCode),
      courier_name: order.courierName,
      waybill: order.waybill,
      tracking_url: order.trackingUrl,
      subtotal: order.subtotal,
      shipping_cost: order.shippingCost,
      total: order.total,
      currency: order.currency,
      discount_total: order.discountTotal,
      charge_total: order.chargeTotal,
      reject_reason: order.rejectReason,
      created_at: order.createdAt,
      items: order.items.map((i) => ({
        name: i.name,
        size_label: i.sizeLabel,
        image_url: i.imageUrl,
        price: i.price,
        original_price: i.originalPrice,
        discount_pct: i.discountPct,
        quantity: i.quantity,
        availability: i.availability,
      })),
      logs: order.logs.map((l) => ({ status: l.status, note: l.note, created_at: l.createdAt })),
      payment_mode: order.payment?.gateway === MANUAL_GATEWAY ? 'manual' : 'production',
      manual_payment: this.manualPaymentView(order),
      contact: await this.contact(),
      // Lets the buyer go back to the payment page if they left before paying
      payment:
        order.status === OrderStatus.PENDING_PAYMENT && order.payment?.redirectUrl
          ? { payment_url: order.payment.redirectUrl }
          : null,
      tracking,
    };
  }

  // ---------- Manual transfer (buyer) ----------

  /**
   * Buyer uploads the transfer receipt. It can be replaced while the order waits
   * for payment; the order then stays open until an admin reviews it.
   */
  async submitPaymentProof(dto: PaymentProofDto, file: Express.Multer.File) {
    const order = await this.findForBuyer(dto);
    this.assertManualPending(order);
    const { url } = await this.imagekit.upload(file);

    const updated = await this.prisma.$transaction(async (tx) => {
      // Re-checked under the row lock: the expiry job or an admin may have acted meanwhile
      const current = await this.lockOrder(tx, order.id);
      this.assertManualPending(current);
      // A declined receipt restarts the window, so this only refuses buyers who never sent one in time
      if (current.paymentDueAt && current.paymentDueAt < new Date()) {
        throw new BadRequestException(
          'The payment deadline has passed. Message us in the chat or on WhatsApp if you already transferred.',
        );
      }
      await tx.payment.update({
        where: { orderId: order.id },
        data: {
          proofUrl: url,
          proofNote: dto.note || null,
          proofSubmittedAt: new Date(),
          transactionStatus: MANUAL_STATUS.SUBMITTED,
          reviewNote: null,
        },
      });
      await tx.orderStatusLog.create({
        data: { orderId: order.id, status: OrderStatus.PENDING_PAYMENT, note: 'Payment proof submitted' },
      });
      return current;
    });

    this.notifyAdmin(updated, 'Payment proof submitted', dto.note);
    return { order_no: order.orderNo, status: MANUAL_STATUS.SUBMITTED };
  }

  // ---------- Mayar webhook ----------

  /**
   * A webhook only says "look at this payment". The state comes from the gateway
   * itself over our authenticated API call, so a forged request changes nothing.
   * Unknown ids get a 2xx: dashboard test buttons send one, and an error would
   * make the gateway retry a payment that will never exist.
   */
  private async handleWebhook(gateway: PaymentGatewayName, ids: unknown[]) {
    const refs = ids.filter((v): v is string => typeof v === 'string' && v.length > 0);
    const payment = refs.length
      ? await this.prisma.payment.findFirst({
          where: { gateway, gatewayRef: { in: refs } },
          select: { orderId: true, gatewayRef: true },
        })
      : null;
    if (!payment?.gatewayRef) {
      this.logger.warn(`Ignored ${gateway} webhook for unknown payment ${refs.join(', ') || '(none)'}`);
      return;
    }

    const status = await this.gateways.get(gateway).getStatus(payment.gatewayRef);
    if (status) await this.applyPaymentStatus(payment.orderId, status);
  }

  /** Mayar's docs do not say whether data.id is the payment request or its transaction, so both are tried. */
  handleMayarWebhook(body: MayarWebhook) {
    return this.handleWebhook('mayar', [body?.data?.productId, body?.data?.id]);
  }

  /** Midtrans payments are keyed by our order number. */
  handleMidtransNotification(n: Pick<MidtransNotification, 'order_id'>) {
    return this.handleWebhook('midtrans', [n?.order_id]);
  }

  private async applyPaymentStatus(orderId: string, s: GatewayStatus) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, payment: true },
    });
    if (!order) return;

    const { outcome, paymentType } = s;
    const paymentData = {
      ...(paymentType && { paymentType }),
      ...(s.transactionId && { transactionId: s.transactionId }),
      transactionStatus: s.status,
      rawNotification: s.raw as Prisma.InputJsonValue,
    };

    // Webhooks and the cron can both report a payment; only PENDING_PAYMENT orders transition
    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      await this.prisma.payment.update({ where: { orderId: order.id }, data: paymentData });
      // A payment page left open can still be paid after the order closed; its stock is
      // gone, so the admin has to refund it. Retried webhooks must not log this twice.
      const closed = order.status === OrderStatus.CANCELLED || order.status === OrderStatus.EXPIRED;
      if (outcome === 'PAID' && closed && order.payment?.transactionStatus !== s.status) {
        this.logger.warn(`Payment received after ${order.orderNo} closed`);
        await this.prisma.orderStatusLog.create({
          data: {
            orderId: order.id,
            status: order.status,
            // Buyers see this log on the track page
            note: 'Payment received after this order closed, a refund is required',
          },
        });
      }
      return;
    }

    if (outcome === 'PAID') {
      const paidAt = new Date();
      await this.prisma.$transaction([
        this.prisma.payment.update({
          where: { orderId: order.id },
          data: { ...paymentData, paidAt },
        }),
        this.prisma.order.update({
          where: { id: order.id },
          data: {
            status: OrderStatus.PAID,
            paidAt,
            logs: { create: { status: OrderStatus.PAID, note: `Paid via ${paymentLabel(paymentType)}` } },
          },
        }),
      ]);
      await this.sendInvoice(order, paymentType, paidAt);
      return;
    }

    if (outcome === 'FAILED') {
      const status = s.expired ? OrderStatus.EXPIRED : OrderStatus.CANCELLED;
      const closed = await this.prisma.$transaction(async (tx) => {
        await tx.payment.update({ where: { orderId: order.id }, data: paymentData });
        return this.closeUnpaid(tx, order.id, status, `Payment ${s.status}`);
      });
      if (closed && status === OrderStatus.EXPIRED) this.notifyExpired(order);
      return;
    }

    await this.prisma.payment.update({ where: { orderId: order.id }, data: paymentData });
  }

  /**
   * Mayar sends no webhook when a payment expires, and Midtrans none for a Snap
   * the buyer closed before picking a method, so orders past the payment window
   * are checked here: settled ones go through the normal flow, unpaid ones are
   * closed at the gateway and their stock released.
   */
  @Cron('* * * * *')
  async expireStaleOrders() {
    const now = new Date();
    const orders = await this.prisma.order.findMany({
      where: {
        status: OrderStatus.PENDING_PAYMENT,
        OR: [
          // Gateway orders: the fixed payment window
          { paymentDueAt: null, createdAt: { lt: new Date(now.getTime() - STALE_ORDER_MS) } },
          // Manual transfers: their own deadline, unless a proof is waiting for review
          {
            paymentDueAt: { lt: now },
            payment: {
              is: {
                OR: [{ transactionStatus: null }, { transactionStatus: { not: MANUAL_STATUS.SUBMITTED } }],
              },
            },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: STALE_ORDER_BATCH,
      include: { payment: { select: { gateway: true, gatewayRef: true } } },
    });

    for (const order of orders) {
      try {
        if (order.payment?.gateway === MANUAL_GATEWAY) {
          const result = await this.closeManual(order.id, OrderStatus.EXPIRED, 'Payment window expired');
          if (result === 'closed') this.notifyExpired(order, true);
          continue;
        }
        const ref = order.payment?.gatewayRef;
        const gateway = order.payment && this.gateways.get(order.payment.gateway);
        const status = gateway && ref ? await gateway.getStatus(ref) : null;
        if (status && status.outcome !== 'PENDING') {
          await this.applyPaymentStatus(order.id, status);
        } else {
          if (status && gateway && ref) await gateway.close(ref);
          const closed = await this.prisma.$transaction((tx) =>
            this.closeUnpaid(tx, order.id, OrderStatus.EXPIRED, 'Payment window expired'),
          );
          if (closed) this.notifyExpired(order);
        }
      } catch (err) {
        // Left pending on purpose: the next run retries it
        this.logger.warn(`Could not expire ${order.orderNo}: ${(err as Error).message}`);
      }
    }
  }

  // ---------- Admin ----------

  async list(query: OrderQueryDto) {
    const where: Prisma.OrderWhereInput = {
      ...(query.status && { status: query.status }),
      ...(query.search && {
        OR: [
          { orderNo: { contains: query.search, mode: 'insensitive' } },
          { customerName: { contains: query.search, mode: 'insensitive' } },
          { customerEmail: { contains: query.search, mode: 'insensitive' } },
        ],
      }),
    };
    const [items, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: {
          items: true,
          payment: { select: { paymentType: true, gateway: true, transactionStatus: true } },
          _count: { select: { messages: { where: { sender: 'BUYER', readAt: null } } } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.order.count({ where }),
    ]);
    return paginate(items, total, query);
  }

  async detail(id: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: detailInclude });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  async confirm(id: string, actor: string) {
    const order = await this.detail(id);
    this.assertStatus(order.status, [OrderStatus.PAID]);
    const updated = await this.prisma.order.update({
      where: { id },
      data: {
        status: OrderStatus.CONFIRMED,
        confirmedAt: new Date(),
        logs: { create: { status: OrderStatus.CONFIRMED, note: 'Order confirmed', actor } },
      },
      include: detailInclude,
    });
    this.notifyStatus(updated, 'Your order has been confirmed and is being prepared.');
    return updated;
  }

  /**
   * Domestic: books a Biteship pickup (waybill + live tracking).
   * International: never touches Biteship; records the courier, tracking number
   * and shipping document entered by the admin.
   * Separate from confirm so PO orders can wait for production.
   */
  async ship(id: string, dto: ManualShipDto, actor: string) {
    const order = await this.detail(id);
    this.assertStatus(order.status, [OrderStatus.CONFIRMED]);

    // Biteship books the pickup only for domestic orders in production; the rest is entered by hand
    const booked =
      order.shippingType === ShippingType.DOMESTIC && shippingMode(this.config) === 'production';
    let data: Prisma.OrderUpdateInput;
    if (booked) {
      const shipment = await this.biteship.createOrder({
        referenceId: order.orderNo,
        origin: await this.shipping.requireOrigin(),
        destination: {
          name: order.customerName,
          phone: order.customerPhone,
          email: order.customerEmail,
          address: order.address,
          areaId: order.areaId,
          postalCode: order.postalCode,
          note: order.note,
        },
        courierCode: order.courierCode,
        courierService: order.courierService,
        items: order.items.map((i) => ({
          name: i.name,
          value: i.price,
          weight: i.weightGram,
          quantity: i.quantity,
        })),
      });
      data = {
        biteshipId: shipment.biteshipId,
        waybill: shipment.waybill,
        trackingId: shipment.trackingId,
        trackingUrl: shipment.trackingUrl,
      };
    } else {
      if (!dto.courier_name || !dto.tracking_number) {
        throw new BadRequestException('Courier name and tracking number are required');
      }
      data = {
        courierName: `${dto.courier_name} (${order.courierName})`,
        waybill: dto.tracking_number,
        trackingUrl: dto.tracking_url,
        shippingDocumentUrl: dto.shipping_document_url,
      };
    }

    const waybill = data.waybill as string | null | undefined;
    // A Biteship booking only schedules the pickup; the webhook reports the real handover
    const updated = await this.prisma.order.update({
      where: { id },
      data: {
        ...data,
        status: OrderStatus.SHIPPED,
        shippedAt: new Date(),
        logs: {
          create: {
            status: OrderStatus.SHIPPED,
            note: `${booked ? 'Courier pickup booked' : 'Handed to courier'}${waybill ? `, tracking no. ${waybill}` : ''}`,
            actor,
          },
        },
      },
      include: detailInclude,
    });
    this.notifyStatus(
      updated,
      booked
        ? 'Your courier pickup is booked. We will email you again once the courier has your package.'
        : 'Your order has been handed over to the courier.',
    );
    return updated;
  }

  /** Manual completion, mainly for international shipments without webhooks. */
  async deliver(id: string, actor: string) {
    const order = await this.detail(id);
    this.assertStatus(order.status, [OrderStatus.SHIPPED]);
    return this.markDelivered(order, actor);
  }

  async reject(id: string, reason: string, actor: string) {
    const order = await this.detail(id);
    this.assertStatus(order.status, [OrderStatus.PAID, OrderStatus.CONFIRMED]);

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.restoreStock(tx, id);
      return tx.order.update({
        where: { id },
        data: {
          status: OrderStatus.REJECTED,
          rejectReason: reason,
          logs: { create: { status: OrderStatus.REJECTED, note: reason, actor } },
        },
        include: detailInclude,
      });
    });
    this.notifyStatus(
      updated,
      `Reason: ${reason}. Your payment will be refunded by our team; contact us if you need help.`,
    );
    return updated;
  }

  /**
   * Admin confirms the transfer arrived. A receipt is optional: buyers may send it
   * by WhatsApp or email, so the admin checks the account mutation, not the upload.
   */
  async approvePayment(id: string, dto: ApprovePaymentDto, actor: string) {
    const paidAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, id);
      if (!order) throw new NotFoundException('Order not found');
      this.assertManualPending(order);
      this.assertSeenProof(order.payment, dto.seen_proof_url);
      await tx.payment.update({
        where: { orderId: id },
        data: {
          transactionStatus: MANUAL_STATUS.APPROVED,
          paymentType: 'manual_transfer',
          paidAt,
          reviewNote: null,
          ...(dto.reference && { transactionId: dto.reference }),
        },
      });
      await tx.order.update({
        where: { id },
        data: {
          status: OrderStatus.PAID,
          paidAt,
          paymentDueAt: null,
          logs: {
            create: {
              status: OrderStatus.PAID,
              note: `Transfer verified${dto.reference ? `, ref. ${dto.reference}` : ''}`,
              actor,
            },
          },
        },
      });
    });

    const updated = await this.detail(id);
    await this.sendInvoice(updated, 'manual_transfer', paidAt);
    return updated;
  }

  /** The receipt does not match a transfer; the buyer gets a fresh window to send a new one. */
  async declinePayment(id: string, reason: string, actor: string, seenProofUrl?: string | null) {
    const hours = manualPaymentWindowHours(this.config);
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, id);
      if (!order) throw new NotFoundException('Order not found');
      this.assertManualPending(order);
      if (order.payment?.transactionStatus !== MANUAL_STATUS.SUBMITTED) {
        throw new BadRequestException('There is no payment proof waiting for review');
      }
      this.assertSeenProof(order.payment, seenProofUrl);
      const fresh = new Date(Date.now() + hours * 60 * 60 * 1000);
      await tx.payment.update({
        where: { orderId: id },
        data: { transactionStatus: MANUAL_STATUS.DECLINED, reviewNote: reason },
      });
      await tx.order.update({
        where: { id },
        data: {
          paymentDueAt: order.paymentDueAt && order.paymentDueAt > fresh ? order.paymentDueAt : fresh,
          logs: {
            create: { status: OrderStatus.PENDING_PAYMENT, note: `Payment proof declined: ${reason}`, actor },
          },
        },
      });
    });

    const updated = await this.detail(id);
    this.notifyStatus(
      updated,
      `We could not verify your transfer receipt. Reason: ${reason}. Please upload a new receipt within ${hours} hours, or message us in the chat.`,
    );
    return updated;
  }

  // ---------- Biteship webhook ----------

  async handleBiteshipWebhook(body: BiteshipWebhook) {
    if (!body.order_id) return;

    // The waybill can be missing at booking and changes when the courier hands over
    const shipment = {
      ...(body.courier_waybill_id && { waybill: body.courier_waybill_id }),
      ...(body.courier_tracking_id && { trackingId: body.courier_tracking_id }),
      ...(body.courier_link && { trackingUrl: body.courier_link }),
    };
    if (Object.keys(shipment).length > 0) {
      await this.prisma.order.updateMany({ where: { biteshipId: body.order_id }, data: shipment });
    }

    const delivered = body.status === 'delivered';
    if (!delivered && !PICKED_UP_STATUSES.includes(body.status ?? '')) return;

    const order = await this.prisma.order.findFirst({
      where: { biteshipId: body.order_id, status: OrderStatus.SHIPPED },
      include: detailInclude,
    });
    if (!order) return;
    if (delivered) {
      await this.markDelivered(order, 'biteship');
      return;
    }

    // Every later status repeats this path, and Biteship retries; the log keeps it to one email
    if (order.logs.some((l) => l.note === PICKED_UP_NOTE)) return;
    await this.prisma.orderStatusLog.create({
      data: { orderId: order.id, status: OrderStatus.SHIPPED, note: PICKED_UP_NOTE, actor: 'biteship' },
    });
    this.notifyStatus(order, 'Your package has been picked up by the courier and is on its way to you.');
  }

  // ---------- helpers ----------

  /**
   * Accounts a buyer can transfer to, with the amount in each account's currency.
   * Indonesian orders pay IDR; buyers abroad may pay USD accounts the order total,
   * or IDR accounts the converted charge.
   */
  private transferInstructions(
    configured: TransferAccount[],
    currency: Currency,
    total: number,
    chargeTotal: number,
  ): TransferInstructions {
    const accounts = configured
      .filter((a) => currency === Currency.USD || a.currency === Currency.IDR)
      .map((a) => ({
        ...a,
        currency: a.currency as Currency,
        amount: a.currency === Currency.USD ? total : chargeTotal,
      }));
    if (accounts.length === 0) {
      throw new ServiceUnavailableException(
        'Payment by transfer is not set up yet, please contact us to order',
      );
    }
    return { accounts };
  }

  private manualPaymentView(order: OrderDetail) {
    const p = order.payment;
    if (p?.gateway !== MANUAL_GATEWAY) return null;
    const pending = order.status === OrderStatus.PENDING_PAYMENT;
    return {
      status: p.transactionStatus,
      // Account numbers only matter while the buyer still has to pay
      accounts: pending ? ((p.instructions as unknown as TransferInstructions | null)?.accounts ?? []) : [],
      due_at: pending ? order.paymentDueAt : null,
      proof_url: p.proofUrl,
      proof_note: p.proofNote,
      proof_submitted_at: p.proofSubmittedAt,
      review_note: p.reviewNote,
    };
  }

  /** Locks the order row so proof uploads, reviews and expiry run one at a time. */
  private async lockOrder(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "orders" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.order.findUnique({ where: { id }, include: { items: true, payment: true } });
  }

  private assertManualPending(
    order: { status: OrderStatus; payment: { gateway: string } | null } | null,
  ): asserts order is NonNullable<typeof order> {
    if (!order) throw new NotFoundException('Order not found');
    if (order.payment?.gateway !== MANUAL_GATEWAY) {
      throw new BadRequestException('This order is not paid by manual transfer');
    }
    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      throw new BadRequestException(
        `This order is ${STATUS_LABEL[order.status].toLowerCase()}. Message us in the chat or on WhatsApp if you already transferred.`,
      );
    }
  }

  /** Refuses a review decision made on a receipt the buyer has since replaced. */
  private assertSeenProof(payment: { proofUrl: string | null } | null, seen: string | null | undefined) {
    if (seen === undefined) return;
    if ((payment?.proofUrl ?? null) !== seen) {
      throw new ConflictException('The buyer sent a new receipt, reload the order and check it first');
    }
  }

  /**
   * Closes an unpaid manual order unless a receipt is waiting for review, or (for
   * expiry) a declined receipt gave the buyer more time since the job read it.
   */
  private closeManual(orderId: string, status: OrderStatus, note: string) {
    return this.prisma.$transaction(async (tx): Promise<'closed' | 'under_review' | 'skipped'> => {
      const order = await this.lockOrder(tx, orderId);
      if (order?.status !== OrderStatus.PENDING_PAYMENT) return 'skipped';
      if (order.payment?.transactionStatus === MANUAL_STATUS.SUBMITTED) return 'under_review';
      if (status === OrderStatus.EXPIRED && order.paymentDueAt && order.paymentDueAt > new Date()) {
        return 'skipped';
      }
      return (await this.closeUnpaid(tx, orderId, status, note)) ? 'closed' : 'skipped';
    });
  }

  private formatDate(d: Date) {
    return d.toLocaleString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Jakarta',
      timeZoneName: 'short',
    });
  }

  /** WhatsApp and email shown to buyers, from admin settings. */
  private async contact() {
    const s = await this.settings.get();
    return { whatsapp: s.whatsapp, email: s.contactEmail };
  }

  /**
   * Tells the admins about something a buyer did, at the email set in admin
   * settings. Fire-and-forget: the buyer's action already succeeded.
   */
  notifyAdmin(
    order: { id: string; orderNo: string; customerName: string; customerEmail: string },
    title: string,
    note?: string | null,
  ) {
    this.settings
      .get()
      .then(({ notifyEmail }) => {
        if (!notifyEmail) return;
        this.mail.sendInBackground(notifyEmail, `${title}: ${order.orderNo}`, 'admin-notice', {
          title,
          orderNo: order.orderNo,
          customerName: order.customerName,
          customerEmail: order.customerEmail,
          note,
          adminUrl: `${this.feUrl()}/admin/orders/${order.id}`,
        });
      })
      .catch((err: Error) => this.logger.warn(`Could not notify admins about ${order.orderNo}: ${err.message}`));
  }

  /** FE_URL may list several origins for CORS; the first is the public site. */
  feUrl() {
    return this.config.getOrThrow<string>('FE_URL').split(',')[0];
  }

  private async markDelivered(order: OrderDetail, actor: string) {
    const updated = await this.prisma.order.update({
      where: { id: order.id },
      data: {
        status: OrderStatus.DELIVERED,
        deliveredAt: new Date(),
        logs: { create: { status: OrderStatus.DELIVERED, note: 'Package delivered', actor } },
      },
      include: detailInclude,
    });
    this.notifyStatus(updated, 'Your package has been delivered. Thank you for shopping with us!');
    return updated;
  }

  /** Returns false when the order was already closed by something else. */
  private async closeUnpaid(tx: Tx, orderId: string, status: OrderStatus, note: string) {
    // Conditional update so a webhook and the expiry job cannot both restore stock
    const { count } = await tx.order.updateMany({
      where: { id: orderId, status: OrderStatus.PENDING_PAYMENT },
      data: { status },
    });
    if (count === 0) return false;
    await tx.orderStatusLog.create({ data: { orderId, status, note } });
    await this.restoreStock(tx, orderId);
    return true;
  }

  private async restoreStock(tx: Tx, orderId: string) {
    const items = await tx.orderItem.findMany({ where: { orderId } });
    for (const item of items) {
      if (item.availability !== ProductAvailability.READY || !item.productId) continue;
      if (item.sizeId) {
        // The size may have been deleted since; then only the product total is restored
        await tx.productSize.updateMany({
          where: { id: item.sizeId },
          data: { stock: { increment: item.quantity } },
        });
      }
      await tx.product.update({
        where: { id: item.productId },
        data: { stock: { increment: item.quantity } },
      });
    }
  }

  /** Couriers need a reachable number: Indonesian mobile, or international format abroad. */
  private assertPhone(phone: string, isDomestic: boolean) {
    const digits = phone.replace(/[\s()-]/g, '');
    if (isDomestic && !/^(\+62|62|0)8\d{7,12}$/.test(digits)) {
      throw new BadRequestException('Invalid Indonesian mobile number');
    }
    if (!isDomestic && !digits.startsWith('+')) {
      throw new BadRequestException('Phone number must include the country code, e.g. +1');
    }
  }

  private assertStatus(current: OrderStatus, allowed: OrderStatus[]) {
    if (!allowed.includes(current)) {
      throw new BadRequestException(`Action not allowed while order is ${STATUS_LABEL[current]}`);
    }
  }

  private generateOrderNo() {
    const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    return `OD-${date}-${randomBytes(4).toString('hex').toUpperCase()}`;
  }

  private trackUrl(orderNo: string) {
    return `${this.config.getOrThrow('FE_URL')}/track?order_no=${orderNo}`;
  }

  /** Street, kelurahan, kecamatan, city, province, postal code, country */
  private formatAddress(o: {
    address: string;
    subDistrict: string | null;
    district: string | null;
    city: string;
    state: string | null;
    postalCode: string;
    countryCode: string;
  }) {
    return [o.address, o.subDistrict, o.district, o.city, o.state, o.postalCode, countryName(o.countryCode)]
      .filter(Boolean)
      .join(', ');
  }

  private invoiceUrl(orderNo: string, email: string) {
    const params = new URLSearchParams({ order_no: orderNo, email });
    return `${this.config.getOrThrow('FE_URL')}/invoice?${params}`;
  }

  /** Saved sender address, or null; a failed lookup must not block an invoice. */
  private async originAddress() {
    try {
      const origin = await this.shipping.getOrigin();
      return origin && `${origin.address}, ${origin.postalCode}`;
    } catch (err) {
      this.logger.warn(`Could not load the sender address: ${(err as Error).message}`);
      return null;
    }
  }

  /** Store details printed on invoices: the sender address from admin settings, the rest from STORE_* env. */
  async storeInfo() {
    return {
      name: this.config.get<string>('STORE_NAME') ?? 'ONLYDEATH',
      tagline: this.config.get<string>('STORE_TAGLINE') ?? '',
      address: (await this.originAddress()) ?? this.config.get<string>('STORE_ADDRESS') ?? '',
      phone: this.config.get<string>('STORE_PHONE') ?? '',
      email: this.config.get<string>('STORE_EMAIL') ?? '',
      website: this.config.get<string>('STORE_WEBSITE') ?? '',
    };
  }

  private async sendInvoice(
    order: Prisma.OrderGetPayload<{ include: { items: true } }>,
    paymentType: string | undefined,
    paidAt: Date,
  ) {
    const m = (n: number) => money(n, order.currency);
    // Lines are listed at the original price; the discount is shown once in the summary
    const originalSubtotal = order.subtotal + order.discountTotal;

    this.mail.sendInBackground(order.customerEmail, `Invoice ${order.orderNo}`, 'invoice', {
      store: await this.storeInfo(),
      orderNo: order.orderNo,
      invoiceDate: paidAt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      customerEmail: order.customerEmail,
      fullAddress: this.formatAddress(order),
      courierName: order.courierName,
      paymentMethod: paymentLabel(paymentType),
      items: order.items.map((i) => ({
        name: i.name,
        details: [
          i.sizeLabel && `Size ${i.sizeLabel}`,
          i.availability === ProductAvailability.PRE_ORDER && 'Pre-order',
          i.discountPct > 0 && `${i.discountPct}% off`,
        ]
          .filter(Boolean)
          .join(' · '),
        price: m(i.originalPrice || i.price),
        quantity: i.quantity,
        lineTotal: m((i.originalPrice || i.price) * i.quantity),
      })),
      // Keeps the column lines running down the page on short orders
      blankRows: Array.from({ length: Math.max(0, 4 - order.items.length) }),
      subtotal: m(originalSubtotal),
      discountTotal: order.discountTotal ? `- ${m(order.discountTotal)}` : null,
      shippingCost: m(order.shippingCost),
      total: m(order.total),
      // International buyers are charged the IDR equivalent by the payment gateway; a manual
      // transfer may have been paid in USD, so no IDR charge is claimed for it
      chargedIdr:
        order.currency === Currency.USD && paymentType !== 'manual_transfer'
          ? money(order.chargeTotal, Currency.IDR)
          : null,
      trackUrl: this.trackUrl(order.orderNo),
      invoiceUrl: this.invoiceUrl(order.orderNo, order.customerEmail),
    });
  }

  private sendPaymentRequest(
    order: Prisma.OrderGetPayload<{ include: { items: true } }>,
    manual?: { instructions: TransferInstructions; whatsapp: string | null; email: string | null },
  ) {
    const m = (n: number) => money(n, order.currency);
    const instructions = manual?.instructions;
    const params = new URLSearchParams({ order_no: order.orderNo, email: order.customerEmail });
    const url = `${this.config.getOrThrow('FE_URL')}/track?${params}`;

    this.mail.sendInBackground(
      order.customerEmail,
      `Complete your payment for ${order.orderNo}`,
      'order-placed',
      {
        orderNo: order.orderNo,
        customerName: order.customerName,
        items: order.items.map((i) => ({
          name: i.name,
          details: i.sizeLabel && `Size ${i.sizeLabel}`,
          quantity: i.quantity,
          lineTotal: m(i.price * i.quantity),
        })),
        courierName: order.courierName,
        shippingCost: m(order.shippingCost),
        total: m(order.total),
        chargedIdr: order.currency === Currency.USD ? money(order.chargeTotal, Currency.IDR) : null,
        paymentMinutes: PAYMENT_WINDOW_MINUTES,
        manual: !!instructions,
        dueAt: order.paymentDueAt && this.formatDate(order.paymentDueAt),
        accounts: instructions?.accounts.map((a) => ({ ...a, amount: money(a.amount, a.currency) })),
        whatsappUrl: manual?.whatsapp && `https://wa.me/${manual.whatsapp}`,
        storeEmail: manual?.email,
        payUrl: url,
        // Only opens a confirmation: mail scanners follow every link they see
        cancelUrl: `${url}&action=cancel`,
      },
    );
  }

  private notifyExpired(order: Prisma.OrderGetPayload<object>, manual = false) {
    this.notifyStatus(
      { ...order, status: OrderStatus.EXPIRED },
      manual
        ? 'The payment deadline has passed without a transfer receipt, so this order was cancelled. If you already transferred, message us in the chat or on WhatsApp and we will sort it out.'
        : `The ${PAYMENT_WINDOW_MINUTES}-minute payment window has ended, so this order was cancelled and no payment was taken. You can place a new order anytime.`,
    );
  }

  private notifyStatus(order: Prisma.OrderGetPayload<object>, note: string) {
    this.mail.sendInBackground(
      order.customerEmail,
      `Order ${order.orderNo}: ${STATUS_LABEL[order.status]}`,
      'order-status',
      {
        orderNo: order.orderNo,
        customerName: order.customerName,
        statusLabel: STATUS_LABEL[order.status],
        note,
        courierName: order.courierName,
        waybill: order.waybill,
        trackingUrl: order.trackingUrl,
        trackUrl: this.trackUrl(order.orderNo),
      },
    );
  }
}
