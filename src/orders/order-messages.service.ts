import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { MailService } from '../mail/mail.service.js';
import { ImageKitService } from '../uploads/uploads.controller.js';
import { MessageSender } from '../generated/prisma/enums.js';
import { OrdersService } from './orders.service.js';
import type { TrackQueryDto } from './dto/order.dto.js';

/** Newest messages returned per request; a thread longer than this is rare for one order. */
const THREAD_LIMIT = 200;

/**
 * One chat thread per order. Buyers reach it with their order number and email,
 * like the track page; admins through the order. Emails only say there is a new
 * message, and only for the first unread one, so a busy thread does not flood inboxes.
 */
@Injectable()
export class OrderMessagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly imagekit: ImageKitService,
    private readonly mail: MailService,
    private readonly orders: OrdersService,
  ) {}

  private async findForBuyer({ order_no, email }: TrackQueryDto) {
    const order = await this.prisma.order.findFirst({
      where: { orderNo: order_no.trim().toUpperCase(), customerEmail: email.toLowerCase() },
    });
    if (!order) throw new NotFoundException('Order not found, check the order number and email');
    return order;
  }

  private async findById(id: string) {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  private async thread(orderId: string) {
    const rows = await this.prisma.orderMessage.findMany({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
      take: THREAD_LIMIT,
    });
    return rows.reverse().map((m) => ({
      id: m.id,
      sender: m.sender,
      body: m.body,
      attachment_url: m.attachmentUrl,
      read_at: m.readAt,
      created_at: m.createdAt,
    }));
  }

  private async create(
    orderId: string,
    sender: MessageSender,
    body: string | undefined,
    file: Express.Multer.File | undefined,
    actor?: string,
  ) {
    const text = body?.trim() ?? '';
    if (!text && !file) throw new BadRequestException('Write a message or attach a file');
    const attachmentUrl = file ? (await this.imagekit.upload(file)).url : null;

    // Unread messages from the same side mean the other side was already emailed
    const waiting = await this.prisma.orderMessage.count({ where: { orderId, sender, readAt: null } });
    const message = await this.prisma.orderMessage.create({
      data: { orderId, sender, body: text, attachmentUrl, actor },
    });
    return { message, firstUnread: waiting === 0 };
  }

  // ---------- Buyer ----------

  /** Opening the thread marks the store's replies as read. */
  async buyerThread(dto: TrackQueryDto) {
    const order = await this.findForBuyer(dto);
    await this.prisma.orderMessage.updateMany({
      where: { orderId: order.id, sender: MessageSender.ADMIN, readAt: null },
      data: { readAt: new Date() },
    });
    return this.thread(order.id);
  }

  async buyerSend(dto: TrackQueryDto & { body?: string }, file?: Express.Multer.File) {
    const order = await this.findForBuyer(dto);
    const { firstUnread } = await this.create(order.id, MessageSender.BUYER, dto.body, file);
    if (firstUnread) this.orders.notifyAdmin(order, 'New message from a buyer');
    return this.thread(order.id);
  }

  // ---------- Admin ----------

  async adminThread(orderId: string) {
    await this.findById(orderId);
    return this.thread(orderId);
  }

  /** Marks only the messages the admin has on screen, so newer ones stay unread. */
  async adminMarkRead(orderId: string, ids: string[]) {
    await this.findById(orderId);
    const { count } = await this.prisma.orderMessage.updateMany({
      where: { orderId, id: { in: ids }, sender: MessageSender.BUYER, readAt: null },
      data: { readAt: new Date() },
    });
    return { marked: count };
  }

  async adminSend(orderId: string, body: string | undefined, file: Express.Multer.File | undefined, actor: string) {
    const order = await this.findById(orderId);
    const { firstUnread } = await this.create(order.id, MessageSender.ADMIN, body, file, actor);
    if (firstUnread) {
      const params = new URLSearchParams({ order_no: order.orderNo, email: order.customerEmail });
      this.mail.sendInBackground(order.customerEmail, `New message about ${order.orderNo}`, 'order-message', {
        customerName: order.customerName,
        orderNo: order.orderNo,
        trackUrl: `${this.orders.feUrl()}/track?${params}#chat`,
      });
    }
    return this.thread(order.id);
  }
}
