import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../common/decorators/public.decorator.js';
import { CurrentUser, type JwtPayload } from '../common/decorators/current-user.decorator.js';
import { ResponseMessage } from '../common/decorators/message.decorator.js';
import { OrdersService } from './orders.service.js';
import { OrderMessagesService } from './order-messages.service.js';
import { ALLOWED_ATTACHMENTS, assertFile, MAX_UPLOAD_SIZE } from '../uploads/uploads.controller.js';
import {
  AdminMessageDto,
  ApprovePaymentDto,
  BuyerMessageDto,
  CheckoutDto,
  DeclinePaymentDto,
  ManualShipDto,
  MarkMessagesReadDto,
  OrderQueryDto,
  PaymentProofDto,
  RejectOrderDto,
  TrackQueryDto,
} from './dto/order.dto.js';

// One file and a handful of short text fields; anything more is refused before the DTO runs
const attachment = FileInterceptor('file', {
  limits: { fileSize: MAX_UPLOAD_SIZE, files: 1, fields: 8, fieldSize: 16 * 1024, parts: 9 },
});
const ATTACHMENT_ERROR = 'File must be a PDF, JPG, PNG or WEBP up to 5 MB';
/** Attachments are optional on chat messages */
const optionalFile = (file?: Express.Multer.File) =>
  file && assertFile(file, ALLOWED_ATTACHMENTS, ATTACHMENT_ERROR);

@Controller('orders')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly messages: OrderMessagesService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('checkout')
  @ResponseMessage('Order placed, please complete the payment')
  checkout(@Body() dto: CheckoutDto) {
    return this.orders.checkout(dto);
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('track')
  track(@Query() query: TrackQueryDto) {
    return this.orders.track(query);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('cancel')
  @HttpCode(200)
  @ResponseMessage('Order cancelled')
  cancel(@Body() dto: TrackQueryDto) {
    return this.orders.cancel(dto);
  }

  /** Manual transfer receipt (multipart: order_no, email, note?, file). */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('payment-proof')
  @HttpCode(200)
  @UseInterceptors(attachment)
  @ResponseMessage('Payment proof sent, we will verify it soon')
  paymentProof(@Body() dto: PaymentProofDto, @UploadedFile() file?: Express.Multer.File) {
    return this.orders.submitPaymentProof(
      dto,
      assertFile(file, ALLOWED_ATTACHMENTS, ATTACHMENT_ERROR),
    );
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('messages')
  buyerMessages(@Query() query: TrackQueryDto) {
    return this.messages.buyerThread(query);
  }

  /** Multipart: order_no, email, body?, file? */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('messages')
  @UseInterceptors(attachment)
  @ResponseMessage('Message sent')
  buyerSend(@Body() dto: BuyerMessageDto, @UploadedFile() file?: Express.Multer.File) {
    return this.messages.buyerSend(dto, optionalFile(file));
  }

  @Get()
  list(@Query() query: OrderQueryDto) {
    return this.orders.list(query);
  }

  @Get(':id')
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.orders.detail(id);
  }

  @Patch(':id/confirm')
  @ResponseMessage('Order confirmed')
  confirm(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return this.orders.confirm(id, user.email);
  }

  @Patch(':id/ship')
  @ResponseMessage('Order marked as shipped')
  ship(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ManualShipDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.orders.ship(id, dto, user.email);
  }

  @Patch(':id/deliver')
  @ResponseMessage('Order marked as delivered')
  deliver(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return this.orders.deliver(id, user.email);
  }

  @Patch(':id/reject')
  @HttpCode(200)
  @ResponseMessage('Order rejected')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectOrderDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.orders.reject(id, dto.reason, user.email);
  }

  @Patch(':id/payment/approve')
  @ResponseMessage('Payment approved')
  approvePayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovePaymentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.orders.approvePayment(id, dto, user.email);
  }

  @Patch(':id/payment/decline')
  @ResponseMessage('Payment proof declined')
  declinePayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeclinePaymentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.orders.declinePayment(id, dto.reason, user.email, dto.seen_proof_url);
  }

  @Get(':id/messages')
  adminMessages(@Param('id', ParseUUIDPipe) id: string) {
    return this.messages.adminThread(id);
  }

  @Patch(':id/messages/read')
  markMessagesRead(@Param('id', ParseUUIDPipe) id: string, @Body() dto: MarkMessagesReadDto) {
    return this.messages.adminMarkRead(id, dto.ids);
  }

  /** Multipart or JSON: body?, file? */
  @Post(':id/messages')
  @UseInterceptors(attachment)
  @ResponseMessage('Message sent')
  adminSend(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminMessageDto,
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.messages.adminSend(id, dto.body, optionalFile(file), user.email);
  }
}
