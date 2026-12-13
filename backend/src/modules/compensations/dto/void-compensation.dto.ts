import { IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class VoidCompensationDto {
  @IsString()
  @IsNotEmpty()
  reasonCode: string;

  @IsString()
  @IsNotEmpty()
  reasonNote: string;

  // Alasan batal cetak (UNLOCK_PRINT intent VOID, §2.16) — default reasonNote.
  @IsOptional()
  @IsString()
  unlockReason?: string;
}
