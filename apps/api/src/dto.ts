import { ApiProperty } from "@nestjs/swagger";
import { IsEmail, IsString, MaxLength, MinLength } from "class-validator";
import { Transform } from "class-transformer";
import { normalizeEmail } from "../../../packages/core/src/identity";

export class LoginBody {
  @ApiProperty({ maxLength: 254 })
  @Transform(({ value }) =>
    typeof value === "string" ? normalizeEmail(value) : value,
  )
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @ApiProperty({ minLength: 1, maxLength: 128, writeOnly: true })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password!: string;
}

export class AccountView {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiProperty({ format: "email" })
  email!: string;

  @ApiProperty()
  displayName!: string;
}

export class ProfileSummary {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ required: false })
  profileGroup?: string;

  @ApiProperty({
    required: false,
    description: "Effective query count when queryCounts=1",
  })
  queryCount?: number;

  @ApiProperty()
  revision!: number;

  @ApiProperty({ enum: ["STANDARD", "CUSTOM"] })
  type!: string;

  @ApiProperty({ enum: ["SHARED", "PRIVATE"] })
  visibility!: string;

  @ApiProperty()
  isActive!: boolean;

  @ApiProperty()
  canEdit!: boolean;

  @ApiProperty()
  canDelete!: boolean;

  @ApiProperty()
  canChangeVisibility!: boolean;

  @ApiProperty({
    type: "object",
    properties: {
      canQuickSearch: { type: "boolean" },
      canExport: { type: "boolean" },
      canReadReports: { type: "boolean" },
      collectorEnabled: { type: "boolean" },
      withAi: { type: "boolean" },
      canGenerate: { type: "boolean" },
      canForceRefresh: { type: "boolean" },
      modes: { type: "array", items: { type: "string" } },
      searchTypes: { type: "array", items: { type: "string" } },
    },
  })
  monitoring!: object;
}

export class ProfileView extends ProfileSummary {
  @ApiProperty({ type: "object", additionalProperties: true })
  config!: object;
}
