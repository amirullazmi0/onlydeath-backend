import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Global,
  Injectable,
  Module,
  Patch,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Public } from '../common/decorators/public.decorator.js';
import { ResponseMessage } from '../common/decorators/message.decorator.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';

/**
 * manual: no payment gateway / courier booking. Buyers transfer and upload proof in the app,
 * admins verify it and enter tracking numbers by hand. production: Mayar/Midtrans and Biteship.
 * Defaults to manual until the store's legal paperwork lets the gateways go live.
 */
export type Mode = 'manual' | 'production';

const readMode = (config: ConfigService, key: string): Mode => {
  const value = (config.get<string>(key) ?? 'manual').trim().toLowerCase();
  if (value !== 'manual' && value !== 'production') {
    throw new Error(`${key} must be "manual" or "production", got "${value}"`);
  }
  return value;
};

export const paymentMode = (config: ConfigService) => readMode(config, 'PAYMENT_MODE');
export const shippingMode = (config: ConfigService) => readMode(config, 'SHIPPING_MODE');

export interface TransferAccount {
  /** Bank or wallet, e.g. BCA, PayPal */
  provider: string;
  number: string;
  holder: string;
  /** Currency this account receives; the buyer transfers the order total in it */
  currency: 'IDR' | 'USD';
}

/** MANUAL_PAYMENT_ACCOUNTS="BCA|1234567890|ONLYDEATH STORE|IDR;PayPal|pay@example.com|ONLYDEATH|USD" */
export const transferAccounts = (config: ConfigService): TransferAccount[] =>
  (config.get<string>('MANUAL_PAYMENT_ACCOUNTS') ?? '')
    .split(';')
    .map((entry) => entry.split('|').map((part) => part.trim()))
    .filter(([provider, number, holder]) => provider && number && holder)
    .map(([provider, number, holder, currency]) => ({
      provider,
      number,
      holder,
      currency: currency?.toUpperCase() === 'USD' ? 'USD' : 'IDR',
    }));

/** How long a buyer has to transfer and upload proof; a declined proof restarts it. */
export const manualPaymentWindowHours = (config: ConfigService) => {
  const hours = Number(config.get<string>('MANUAL_PAYMENT_WINDOW_HOURS') ?? 24);
  return Number.isFinite(hours) && hours > 0 ? hours : 24;
};

/**
 * WhatsApp needs the number with its country code and no "+" or "0" prefix.
 * Indonesian 08... numbers become 628...; anything else unclear is dropped.
 */
export const whatsappNumber = (raw?: string | null) => {
  if (!raw) return null;
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  if (trimmed.startsWith('+') || digits.startsWith('62')) return digits.length >= 9 ? digits : null;
  if (digits.startsWith('08')) return `62${digits.slice(1)}`;
  return null;
};

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
/** An emptied field clears the setting, so the env fallback applies again */
const emptyToNull = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || null : value;

export class TransferAccountDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  provider: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  number: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  holder: string;

  @IsIn(['IDR', 'USD'])
  currency: 'IDR' | 'USD';
}

export class UpdateStoreSettingsDto {
  @Transform(emptyToNull)
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(30)
  whatsapp: string | null;

  @Transform(emptyToNull)
  @ValidateIf((_, v) => v !== null)
  @IsEmail()
  @MaxLength(255)
  contact_email: string | null;

  @Transform(emptyToNull)
  @ValidateIf((_, v) => v !== null)
  @IsEmail()
  @MaxLength(255)
  notify_email: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => TransferAccountDto)
  transfer_accounts?: TransferAccountDto[];
}

/** Contact and transfer details: admin settings first, env for anything left empty. */
export interface StoreSettings {
  whatsapp: string | null;
  contactEmail: string | null;
  notifyEmail: string | null;
  accounts: TransferAccount[];
}

@Injectable()
export class StoreSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /** What admin settings saved, without env fallbacks, for the settings form. */
  async saved() {
    const row = await this.prisma.storeSetting.findUnique({ where: { id: 1 } });
    return {
      whatsapp: row?.whatsapp ?? null,
      contact_email: row?.contactEmail ?? null,
      notify_email: row?.notifyEmail ?? null,
      transfer_accounts: (row?.transferAccounts as unknown as TransferAccount[] | undefined) ?? [],
    };
  }

  async get(): Promise<StoreSettings> {
    const saved = await this.saved();
    const env = (key: string) => this.config.get<string>(key) || null;
    return {
      whatsapp:
        saved.whatsapp ?? whatsappNumber(env('STORE_WHATSAPP')) ?? whatsappNumber(env('STORE_PHONE')),
      contactEmail: saved.contact_email ?? env('STORE_EMAIL'),
      notifyEmail: saved.notify_email ?? env('STORE_EMAIL') ?? env('ADMIN_EMAIL'),
      accounts: saved.transfer_accounts.length ? saved.transfer_accounts : transferAccounts(this.config),
    };
  }

  async update(dto: UpdateStoreSettingsDto) {
    const whatsapp = dto.whatsapp === null ? null : whatsappNumber(dto.whatsapp);
    if (dto.whatsapp !== null && !whatsapp) {
      throw new BadRequestException('WhatsApp number must include the country code, e.g. 6281234567890');
    }
    const data = {
      whatsapp,
      contactEmail: dto.contact_email?.toLowerCase() ?? null,
      notifyEmail: dto.notify_email?.toLowerCase() ?? null,
      ...(dto.transfer_accounts && {
        transferAccounts: dto.transfer_accounts as unknown as Prisma.InputJsonValue,
      }),
    };
    await this.prisma.storeSetting.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    return this.saved();
  }
}

@Controller('store')
export class StoreController {
  constructor(
    private readonly config: ConfigService,
    private readonly settings: StoreSettingsService,
  ) {}

  /** What the storefront needs to show checkout and contact options. */
  @Public()
  @Get('config')
  async get() {
    const s = await this.settings.get();
    return {
      payment_mode: paymentMode(this.config),
      shipping_mode: shippingMode(this.config),
      manual_payment: { accounts: s.accounts, window_hours: manualPaymentWindowHours(this.config) },
      contact: { whatsapp: s.whatsapp, email: s.contactEmail },
    };
  }

  @Get('settings')
  saved() {
    return this.settings.saved();
  }

  @Patch('settings')
  @ResponseMessage('Store settings saved')
  update(@Body() dto: UpdateStoreSettingsDto) {
    return this.settings.update(dto);
  }
}

@Global()
@Module({
  controllers: [StoreController],
  providers: [StoreSettingsService],
  exports: [StoreSettingsService],
})
export class StoreModule {}
