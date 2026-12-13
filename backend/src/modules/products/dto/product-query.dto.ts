import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

export class ProductQueryDto extends PaginationQueryDto {
  // Feedback testing 10 Des 2026 #7 (keputusan user 12 Des 2026): harga pokok
  // tampil di Master Produk HANYA untuk MASTER/SUPERVISOR. Diabaikan untuk
  // OPERATOR di controller — batas jual-rugi tetap tersembunyi (§2.17).
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  includeCost?: boolean;
}
