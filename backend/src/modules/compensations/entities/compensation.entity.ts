import {
  Column,
  CreateDateColumn,
  Entity,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { CompensationLine } from './compensation-line.entity';

export enum CompensationPostingStatus {
  POSTED = 'POSTED',
  VOIDED = 'VOIDED',
}

export enum CompensationPrintStatus {
  NOT_PRINTED = 'NOT_PRINTED',
  PRINTED = 'PRINTED',
  PRINT_CANCELLED = 'PRINT_CANCELLED',
}

/**
 * Kompensasi Hutang-Piutang, dokumen KP (12 Des 2026, feedback testing
 * 10 Des #5 — belum dikonfirmasi ulang ke klien). Barter: hutang toko ke
 * pihak X (faktur pembelian, X sebagai supplier) disaling-hapuskan dengan
 * piutang pihak X (faktur penjualan, X sebagai pelanggan). Master pelanggan
 * & supplier terpisah, jadi keduanya dipilih eksplisit.
 */
@Entity('compensations')
export class Compensation {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'compensation_number', unique: true })
  compensationNumber: string;

  // Kolom DATE — dibaca sebagai string YYYY-MM-DD (hindari geser timezone).
  @Column({ name: 'compensation_date', type: 'date' })
  compensationDate: string;

  @Column({ name: 'customer_id', type: 'uuid' })
  customerId: string;

  @Column({ name: 'supplier_id', type: 'uuid' })
  supplierId: string;

  @Column({ type: 'numeric', precision: 16, scale: 2 })
  amount: string;

  @Column({ type: 'text', nullable: true })
  notes: string | null;

  @Column({
    name: 'posting_status',
    type: 'varchar',
    length: 20,
    default: CompensationPostingStatus.POSTED,
  })
  postingStatus: CompensationPostingStatus;

  @Column({
    name: 'print_status',
    type: 'varchar',
    length: 20,
    default: CompensationPrintStatus.NOT_PRINTED,
  })
  printStatus: CompensationPrintStatus;

  @Column({ name: 'print_count', type: 'int', default: 0 })
  printCount: number;

  @Column({ name: 'printed_at', type: 'timestamptz', nullable: true })
  printedAt: Date | null;

  @Column({ name: 'revision_number', type: 'int', default: 0 })
  revisionNumber: number;

  @Column({ name: 'void_reason_code', type: 'varchar', nullable: true })
  voidReasonCode: string | null;

  @Column({ name: 'void_reason_note', type: 'text', nullable: true })
  voidReasonNote: string | null;

  @Column({ name: 'created_by', type: 'uuid' })
  createdBy: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  @OneToMany(() => CompensationLine, (line) => line.compensation)
  lines: CompensationLine[];
}
