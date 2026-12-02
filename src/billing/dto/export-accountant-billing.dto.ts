import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsDate,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
} from 'class-validator';
import type { AccountantExportCategory } from '../accountant-export';

function emptyToUndefined(value: unknown) {
  if (value === '' || value === 'all' || value == null) return undefined;
  return value;
}

export class ExportAccountantBillingDto {
  @IsIn(['pharmacy', 'reception', 'procedure'])
  category: AccountantExportCategory;

  @IsOptional()
  @IsString()
  q?: string;

  @IsOptional()
  @Transform(({ value }) => emptyToUndefined(value))
  @IsEnum(['Cash', 'Card', 'UPI'])
  method?: 'Cash' | 'Card' | 'UPI';

  @IsOptional()
  @Transform(({ value }) => emptyToUndefined(value))
  @IsIn(['Paid', 'Partial', 'Unpaid'])
  status?: 'Paid' | 'Partial' | 'Unpaid';

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  startDate?: Date;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  endDate?: Date;

  @IsOptional()
  @Transform(({ value }) => emptyToUndefined(value))
  @IsIn(['new', 'existing'])
  patientVisitor?: 'new' | 'existing';

  @IsOptional()
  @Transform(({ value }) => {
    if (value == null || value === '') return undefined;
    const list = (Array.isArray(value) ? value : [value])
      .map((item) => String(item).trim())
      .filter(Boolean);
    return list.length ? list : undefined;
  })
  @IsArray()
  @IsString({ each: true })
  doctor?: string[];

  @IsOptional()
  @Transform(({ value }) => {
    const text = String(value ?? '').trim();
    return text || undefined;
  })
  @IsString()
  therapist?: string;

  @IsOptional()
  @Transform(({ value }) => emptyToUndefined(value))
  @IsIn(['pharmacy', 'procedure', 'reception', 'other'])
  billType?: 'pharmacy' | 'procedure' | 'reception' | 'other';
}
