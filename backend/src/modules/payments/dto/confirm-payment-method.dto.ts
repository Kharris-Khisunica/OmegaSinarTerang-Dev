import { IsNumber, IsPositive, IsUUID } from 'class-validator';

export class ConfirmPaymentMethodDto {
  @IsUUID()
  cashAccountId: string;

  @IsNumber()
  @IsPositive()
  amount: number;
}
