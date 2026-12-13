import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { PaymentInvoiceType } from '../../payments/entities/payment.entity';

export class CreateCompensationLineDto {
  @IsEnum(PaymentInvoiceType)
  invoiceType: PaymentInvoiceType;

  @IsUUID()
  invoiceId: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  amount: number;
}

export class CreateCompensationDto {
  @IsDateString()
  compensationDate: string;

  // Pihak X sebagai PELANGGAN (pemilik faktur penjualan).
  @IsUUID()
  customerId: string;

  // Pihak X sebagai SUPPLIER (pemilik faktur pembelian).
  @IsUUID()
  supplierId: string;

  @IsOptional()
  @IsString()
  notes?: string;

  // Minimal satu faktur penjualan + satu faktur pembelian (divalidasi
  // service), Σ keduanya wajib sama.
  @IsArray()
  @ArrayMinSize(2)
  @ValidateNested({ each: true })
  @Type(() => CreateCompensationLineDto)
  lines: CreateCompensationLineDto[];
}
