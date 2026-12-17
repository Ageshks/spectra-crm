import { IsBoolean, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength, ValidateIf } from 'class-validator';
import { PaginationDto } from '../../../common/dto/pagination.dto';
import { ToBoolean } from '../../../common/utils/transformers';

export class CreateCategoryDto {
  @IsOptional()
  @IsUUID()
  companyId?: string;

  /** Main category this subcategory belongs to. Leave out for a main category. */
  @IsOptional()
  @IsUUID()
  parentId?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  image?: string;

  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateCategoryDto {
  /** Moves the subcategory under another main category. */
  @ValidateIf((dto: UpdateCategoryDto) => dto.parentId !== undefined)
  @IsUUID()
  parentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  image?: string;

  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isActive?: boolean;
}

export class CategoryTreeDto {
  @IsOptional()
  @IsString()
  companySlug?: string;
}

export class ListCategoriesDto extends PaginationDto {
  @IsOptional()
  @IsString()
  companySlug?: string;

  /** Only the subcategories of this main category. */
  @IsOptional()
  @IsUUID()
  parentId?: string;

  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isActive?: boolean;
}
