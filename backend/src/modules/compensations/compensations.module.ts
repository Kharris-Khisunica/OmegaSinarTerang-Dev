import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AccountResolverModule } from '../../core/account-resolver/account-resolver.module';
import { DocumentCounterModule } from '../../core/document-counter/document-counter.module';
import { DocumentReviseModule } from '../../core/document-revise/document-revise.module';
import { JournalPosterModule } from '../../core/journal-poster/journal-poster.module';
import { PrintLockModule } from '../../core/print-lock/print-lock.module';
import { ReceivablesModule } from '../../core/receivables/receivables.module';
import { StepUpModule } from '../../core/step-up/step-up.module';
import { VoidModule } from '../../core/void/void.module';
import { PaymentsModule } from '../payments/payments.module';
import { CompensationVoidHook } from './compensation-void.hook';
import { CompensationsController } from './compensations.controller';
import { CompensationsService } from './compensations.service';
import { CompensationLine } from './entities/compensation-line.entity';
import { Compensation } from './entities/compensation.entity';

// Barter Barang (KP, 12 Des 2026). PaymentsModule — satu logika
// "sisa faktur" (lockInvoiceAndGetOutstandingCents) untuk Payment & KP.
@Module({
  imports: [
    TypeOrmModule.forFeature([Compensation, CompensationLine]),
    AccountResolverModule,
    DocumentCounterModule,
    DocumentReviseModule,
    JournalPosterModule,
    PrintLockModule,
    ReceivablesModule,
    StepUpModule,
    VoidModule,
    PaymentsModule,
  ],
  controllers: [CompensationsController],
  providers: [CompensationsService, CompensationVoidHook],
})
export class CompensationsModule {}
