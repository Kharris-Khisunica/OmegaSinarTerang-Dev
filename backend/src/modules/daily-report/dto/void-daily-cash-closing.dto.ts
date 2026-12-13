import { IsNotEmpty, IsString } from 'class-validator';

export class VoidDailyCashClosingDto {
  @IsString()
  @IsNotEmpty()
  reasonCode: string;

  @IsString()
  @IsNotEmpty()
  reasonNote: string;
}
