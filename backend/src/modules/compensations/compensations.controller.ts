import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import { Role } from '../../common/enums/role.enum';
import { Audit } from '../audit/decorators/audit.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { AuthenticatedUser } from '../auth/types/jwt-payload.interface';
import { CompensationsService } from './compensations.service';
import { CompensationQueryDto } from './dto/compensation-query.dto';
import { CreateCompensationDto } from './dto/create-compensation.dto';
import { ReviseCompensationDto } from './dto/revise-compensation.dto';
import { VoidCompensationDto } from './dto/void-compensation.dto';

interface RequestWithUser extends Request {
  user: AuthenticatedUser;
}

// Barter Barang (KP, 12 Des 2026). Write MASTER+OPERATOR (pola
// Payment, CLAUDE.md §5), baca semua role.
@Controller('compensations')
export class CompensationsController {
  constructor(private readonly compensationsService: CompensationsService) {}

  @Get()
  findAll(@Query() query: CompensationQueryDto) {
    return this.compensationsService.findAll(query);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.compensationsService.findOne(id);
  }

  @Roles(Role.MASTER, Role.OPERATOR)
  @Audit('CREATE', 'compensations')
  @Post()
  create(@Body() dto: CreateCompensationDto, @Req() req: RequestWithUser) {
    return this.compensationsService.create(dto, req.user);
  }

  // x-authorization-request-id -> UNLOCK_PRINT intent EDIT (hanya PRINTED).
  @Roles(Role.MASTER, Role.OPERATOR)
  @Audit('REVISE', 'compensations')
  @Patch(':id/revise')
  revise(
    @Param('id') id: string,
    @Body() dto: ReviseCompensationDto,
    @Req() req: RequestWithUser,
  ) {
    return this.compensationsService.reviseCompensation(
      id,
      dto,
      req.user,
      headerValue(req, 'x-authorization-request-id'),
    );
  }

  @Audit('PRINT', 'compensations')
  @Post(':id/print')
  print(@Param('id') id: string) {
    return this.compensationsService.registerPrint(id);
  }

  // DUA header independen, pola Retur Penjualan:
  //   x-authorization-request-id       -> UNLOCK_PRINT (§2.16)
  //   x-void-authorization-request-id  -> VOID_DOCUMENT (§2.13, OPERATOR)
  @Roles(Role.MASTER, Role.OPERATOR)
  @Audit('VOID', 'compensations')
  @Post(':id/void')
  voidCompensation(
    @Param('id') id: string,
    @Body() dto: VoidCompensationDto,
    @Req() req: RequestWithUser,
  ) {
    return this.compensationsService.voidCompensation(
      id,
      dto,
      req.user,
      headerValue(req, 'x-authorization-request-id'),
      headerValue(req, 'x-void-authorization-request-id'),
    );
  }
}

function headerValue(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}
