import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum DailyCashClosingPostingStatus {
  POSTED = 'POSTED',
  VOIDED = 'VOIDED',
}

/**
 * Tutup Kas Harian (13 Des 2026) — lihat migration
 * CreateDailyCashClosings1785080602995. Angka saldo di sini adalah SNAPSHOT
 * saat penutupan (dasar hitung kedua PB), bukan sumber kebenaran — buku
 * besar tetap satu-satunya sumber kebenaran saldo kas.
 */
@Entity('daily_cash_closings')
export class DailyCashClosing {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'closing_date', type: 'date' })
  closingDate: string;

  @Column({
    name: 'store_cash_balance',
    type: 'numeric',
    precision: 16,
    scale: 2,
  })
  storeCashBalance: string;

  @Column({
    name: 'petty_cash_balance',
    type: 'numeric',
    precision: 16,
    scale: 2,
  })
  pettyCashBalance: string;

  @Column({
    name: 'petty_cash_target',
    type: 'numeric',
    precision: 16,
    scale: 2,
  })
  pettyCashTarget: string;

  @Column({ name: 'refill_amount', type: 'numeric', precision: 16, scale: 2 })
  refillAmount: string;

  @Column({ name: 'deposit_amount', type: 'numeric', precision: 16, scale: 2 })
  depositAmount: string;

  @Column({ name: 'refill_transfer_id', type: 'uuid', nullable: true })
  refillTransferId: string | null;

  @Column({ name: 'deposit_transfer_id', type: 'uuid', nullable: true })
  depositTransferId: string | null;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @Column({
    name: 'posting_status',
    type: 'enum',
    enum: DailyCashClosingPostingStatus,
    enumName: 'daily_cash_closing_posting_status',
    default: DailyCashClosingPostingStatus.POSTED,
  })
  postingStatus: DailyCashClosingPostingStatus;

  @Column({ name: 'void_reason_code', type: 'varchar', nullable: true })
  voidReasonCode: string | null;

  @Column({ name: 'void_reason_note', type: 'text', nullable: true })
  voidReasonNote: string | null;

  @Column({ name: 'voided_by', type: 'uuid', nullable: true })
  voidedBy: string | null;

  @Column({ name: 'voided_at', type: 'timestamptz', nullable: true })
  voidedAt: Date | null;

  @Column({ name: 'created_by', type: 'uuid' })
  createdBy: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
