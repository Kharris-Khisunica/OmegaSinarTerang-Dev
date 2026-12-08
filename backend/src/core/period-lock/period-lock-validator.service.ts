import { BadRequestException, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';

/**
 * Satu titik masuk pemeriksaan tanggal transaksi (CLAUDE.md §2.9, §0). Untuk
 * MVP hanya memeriksa backdate — pemeriksaan periode tertutup menyusul
 * pasca-MVP (§0/§2.15), diselipkan ke `validate()` ini, bukan disebar ke
 * modul lain.
 *
 * Stateless (tanpa constructor dependency), persis DocumentCounterService —
 * supaya bisa `new` langsung di test tanpa Nest DI.
 */
@Injectable()
export class PeriodLockValidatorService {
  /**
   * `maxDaysOverride` dipakai HANYA oleh JournalPosterService.post() lewat
   * `PostJournalDto.periodLockMaxDaysOverride` (Hari 17, operational-expenses
   * — klien setuju mundur 7 hari khusus modul ini, docs/
   * PERTANYAAN_KLIEN_BIAYA_OPERASIONAL.md §12). Modul lain tidak mengisi
   * field itu sehingga tetap memakai default `settings.backdate_max_days` —
   * satu titik masuk (§2.9) tetap satu, override tidak bocor ke modul lain.
   */
  async validate(
    date: Date,
    manager: EntityManager,
    maxDaysOverride?: number,
  ): Promise<void> {
    const rows: { value: string }[] = await manager.query(
      `SELECT value FROM settings WHERE key = 'backdate_max_days'`,
    );
    const maxDays = maxDaysOverride ?? (rows[0] ? Number(rows[0].value) : 2);

    const today = startOfUtcDay(new Date());
    const target = startOfUtcDay(date);
    const diffDays = Math.round(
      (today.getTime() - target.getTime()) / 86_400_000,
    );

    if (diffDays < 0) {
      throw new BadRequestException(
        'Tanggal transaksi tidak boleh di masa depan.',
      );
    }
    if (diffDays > maxDays) {
      throw new BadRequestException(
        `Tanggal transaksi maksimal mundur ${maxDays} hari dari hari ini.`,
      );
    }
  }
}

function startOfUtcDay(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}
