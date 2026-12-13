import { IsDateString } from 'class-validator';

export class DailyReportQueryDto {
  @IsDateString()
  date: string;
}
