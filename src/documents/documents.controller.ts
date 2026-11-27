import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Roles } from '../auth/roles.decorator';
import { OPERATIONAL_ROLES, SALES_MODULE_ROLES } from '../auth/role-groups';
import { DocumentsService } from './documents.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import {
  DocumentListResponse,
  DocumentResponse,
} from './dto/document-response.dto';
import {
  BulkActionResponse,
  BulkDeleteDocumentsDto,
} from './dto/bulk-delete-documents.dto';
import { RequirePermission } from '../permissions/require-permission.decorator';
import { StorageEnabledGuard } from '../storage/disabled-storage.service';

/**
 * Thin by design: validation is the DTO's job, storage and scoping the service's.
 *
 * Open to the operational roles as well (ADR-0084): documents carry their own per-user
 * access (owner or granted, DOC-01.1), not sales scoping, so a post-sale user sees only
 * what they uploaded or were given.
 *
 * Every document is a stored file, so the whole module answers 503 while the server has no file
 * storage (ADR-0106).
 */
@Controller('documents')
@Roles(...SALES_MODULE_ROLES, ...OPERATIONAL_ROLES)
@UseGuards(StorageEnabledGuard)
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  /** GET /api/documents — one scoped page of documents plus the total (DOC-03.1). */
  @RequirePermission('documents', 'view')
  @Get()
  list(@Query() query: ListDocumentsQueryDto): Promise<DocumentListResponse> {
    return this.documents.list(query);
  }

  /** GET /api/documents/:id — one scoped document, loaded by the Edit drawer (DOC-04.1). */
  @RequirePermission('documents', 'view')
  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<DocumentResponse> {
    return this.documents.findById(id);
  }

  /** PATCH /api/documents/:id — rename and/or change access (DOC-04.1). */
  @RequirePermission('documents', 'edit')
  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDocumentDto,
  ): Promise<DocumentResponse> {
    return this.documents.update(id, dto);
  }

  /** DELETE /api/documents/:id — permanently remove the document and its file (DOC-05.1). */
  @RequirePermission('documents', 'delete')
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string): Promise<{ id: string }> {
    return this.documents.remove(id);
  }

  /**
   * POST /api/documents/bulk/delete — permanently remove the selected documents (DOC-08.1).
   * POST (not DELETE) because it carries a body and returns a per-item result; 200, as it
   * acts on existing documents rather than creating one.
   */
  @RequirePermission('documents', 'delete')
  @Post('bulk/delete')
  @HttpCode(200)
  bulkDelete(@Body() dto: BulkDeleteDocumentsDto): Promise<BulkActionResponse> {
    return this.documents.bulkDelete(dto);
  }

  /**
   * POST /api/documents — upload a company-wide document (DOC-02.1). Multipart: the `file`
   * part is buffered in memory (multer default) and handed to the shared StorageService; the
   * text parts (File name, Select Users, category) validate through CreateDocumentDto. A file
   * over the storage limit is refused with a 413 while it streams in (DocumentsModule).
   */
  @RequirePermission('documents', 'create')
  @Post()
  @UseInterceptors(FileInterceptor('file'))
  create(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: CreateDocumentDto,
  ): Promise<DocumentResponse> {
    return this.documents.create(file, dto);
  }
}
