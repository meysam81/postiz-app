import {
  IsBoolean,
  IsDefined,
  IsOptional,
  IsString,
  IsUrl,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class HackerNewsSettingsDto {
  @IsString()
  @MinLength(1)
  @IsDefined()
  title: string;

  @IsUrl()
  @IsDefined()
  url: string;

  @IsBoolean()
  @IsOptional()
  active_thread_finisher?: boolean;

  @IsString()
  @ValidateIf((o) => o.active_thread_finisher)
  @IsOptional()
  thread_finisher?: string;
}
