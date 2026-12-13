import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { PaymentInvoiceType } from '../../payments/entities/payment.entity';
import { Compensation } from './compensation.entity';

/**
 * Satu faktur yang dikompensasikan. invoice_type + invoice_id POLIMORFIK
 * (pola `payments`) — SALES = faktur penjualan pelanggan, PURCHASE = faktur
 * pembelian supplier. Σ SALES = Σ PURCHASE = compensations.amount.
 */
@Entity('compensation_lines')
export class CompensationLine {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'compensation_id', type: 'uuid' })
  compensationId: string;

  @ManyToOne(() => Compensation, (c) => c.lines)
  @JoinColumn({ name: 'compensation_id' })
  compensation: Compensation;

  @Column({ name: 'line_order', type: 'int' })
  lineOrder: number;

  @Column({
    name: 'invoice_type',
    type: 'enum',
    enum: PaymentInvoiceType,
    enumName: 'payment_invoice_type',
  })
  invoiceType: PaymentInvoiceType;

  @Column({ name: 'invoice_id', type: 'uuid' })
  invoiceId: string;

  @Column({ type: 'numeric', precision: 16, scale: 2 })
  amount: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
