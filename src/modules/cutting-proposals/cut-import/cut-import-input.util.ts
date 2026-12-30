/**
 * Kiểm hình dạng và giới hạn của dữ liệu giao diện gửi lên (không tin được). Sai thì ném 400 kèm câu
 * tiếng Việt; đúng thì trả bản sao chỉ gồm các trường đã biết.
 */
import { BadRequestException } from '@nestjs/common';
import { CUT_MAX_BARS } from './cut-file-parser.util';
import {
  CUT_IMPORT_MAX_BYTES,
  CUT_IMPORT_MAX_COLS,
  CUT_IMPORT_MAX_FILES,
  CUT_IMPORT_MAX_ROWS,
  CUT_IMPORT_MAX_SHEETS,
} from './cut-import.types';
import type { CutImportEdits, CutImportFileInput } from './cut-import.types';

const MAX_CELL_CHARS = 1000;
const MAX_KEY_CHARS = 200;
const MAX_EDIT_ENTRIES = 20_000;
const MAX_EDIT_LENGTH_MM = 1_000_000;

interface Budget {
  sheets: number;
  bytes: number;
}

function fail(message: string): never {
  throw new BadRequestException(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asArray(value: unknown, message: string): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : fail(message);
}

/** Bỏ ký tự rỗng và emoji bị cắt đôi: Postgres không ghi được. */
function cleanText(text: string): string {
  return Buffer.from(text.replaceAll('\0', ''), 'utf8').toString('utf8');
}

function readText(value: unknown, message: string): string {
  return typeof value === 'string' && value !== '' && value.length <= MAX_KEY_CHARS
    ? value
    : fail(message);
}

function readCell(value: unknown, budget: Budget, fileName: string): string {
  if (value === null || value === undefined) return '';
  let text: string;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number' && Number.isFinite(value)) text = String(value);
  else if (typeof value === 'boolean') text = String(value);
  else return fail(`${fileName}: có ô không đọc được`);
  // +3 cho dấu nháy và dấu phẩy khi gửi: nhiều ô rỗng cũng tính vào giới hạn.
  budget.bytes += Buffer.byteLength(text) + 3;
  if (budget.bytes > CUT_IMPORT_MAX_BYTES) {
    fail(`Các file gửi lên quá ${CUT_IMPORT_MAX_BYTES / 1024 / 1024} MB, bỏ bớt file`);
  }
  return cleanText(text.slice(0, MAX_CELL_CHARS));
}

function readRows(value: unknown, budget: Budget, fileName: string): string[][] {
  const rows = asArray(value, `${fileName}: có sheet không có dòng`);
  if (rows.length > CUT_IMPORT_MAX_ROWS) {
    fail(`${fileName}: có sheet quá ${CUT_IMPORT_MAX_ROWS} dòng`);
  }
  return rows.map((row) => {
    if (row === null || row === undefined) return [];
    const cells = asArray(row, `${fileName}: có dòng không đọc được`);
    if (cells.length > CUT_IMPORT_MAX_COLS) {
      fail(`${fileName}: có dòng quá ${CUT_IMPORT_MAX_COLS} cột`);
    }
    // Array.from để ô bị hổng cũng thành ''.
    return Array.from(cells, (cell) => readCell(cell, budget, fileName));
  });
}

function readFile(value: unknown, budget: Budget): CutImportFileInput {
  if (!isRecord(value)) fail('Nội dung file không hợp lệ');
  const fileName =
    typeof value.fileName === 'string'
      ? cleanText(value.fileName.trim().slice(0, MAX_KEY_CHARS))
      : '';
  if (!fileName) fail('Có file thiếu tên');
  const key = readText(value.key, `${fileName}: thiếu mã file`);
  const sheets = asArray(value.sheets, `${fileName}: không có sheet nào`);
  budget.sheets += sheets.length;
  if (budget.sheets > CUT_IMPORT_MAX_SHEETS) {
    fail(`Các file gửi lên có quá ${CUT_IMPORT_MAX_SHEETS} sheet, bỏ bớt file`);
  }
  return {
    key,
    fileName,
    sheets: sheets.map((sheet) => {
      if (!isRecord(sheet) || typeof sheet.name !== 'string') {
        fail(`${fileName}: có sheet không đọc được`);
      }
      return {
        name: cleanText(sheet.name.slice(0, MAX_KEY_CHARS)),
        rows: readRows(sheet.rows, budget, fileName),
      };
    }),
  };
}

export function readCutImportFiles(raw: unknown): CutImportFileInput[] {
  const list = asArray(raw, 'Danh sách file không hợp lệ');
  if (list.length === 0) fail('Chưa chọn file nào');
  if (list.length > CUT_IMPORT_MAX_FILES) fail(`Mỗi lần gửi tối đa ${CUT_IMPORT_MAX_FILES} file`);
  const budget: Budget = { sheets: 0, bytes: 0 };
  const files = list.map((file) => readFile(file, budget));
  if (new Set(files.map((f) => f.key)).size !== files.length) {
    fail('Có hai file trùng mã, tải lại file');
  }
  return files;
}

// ---------- Chỗ người nhập sửa ----------

const BAD_EDITS = 'Số liệu đã sửa không hợp lệ, tải lại file';

function readCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= CUT_MAX_BARS
    ? value
    : fail(`Số cây và số đoạn phải là số nguyên từ 0 đến ${CUT_MAX_BARS}`);
}

function readLength(value: unknown): number {
  return typeof value === 'number' && value > 0 && value <= MAX_EDIT_LENGTH_MM
    ? value
    : fail('Dài cây phải là số lớn hơn 0');
}

function readMap<T>(value: unknown, read: (item: unknown) => T): Record<string, T> {
  if (!isRecord(value)) fail(BAD_EDITS);
  const entries = Object.entries(value);
  if (entries.length > MAX_EDIT_ENTRIES) fail(BAD_EDITS);
  return Object.fromEntries(
    entries.map(([key, item]) => {
      if (key.length > MAX_KEY_CHARS) fail(BAD_EDITS);
      return [key, read(item)];
    }),
  );
}

function readList<T>(value: unknown, read: (item: Record<string, unknown>) => T): T[] {
  const list = asArray(value, BAD_EDITS);
  if (list.length > MAX_EDIT_ENTRIES) fail(BAD_EDITS);
  return list.map((item) => (isRecord(item) ? read(item) : fail(BAD_EDITS)));
}

export function readCutImportEdits(raw: unknown): CutImportEdits {
  if (raw === null || raw === undefined) return {};
  if (!isRecord(raw)) fail(BAD_EDITS);
  const edits: CutImportEdits = {};
  if (raw.materialChoices !== undefined) {
    edits.materialChoices = readMap(raw.materialChoices, (v) => readText(v, BAD_EDITS));
  }
  if (raw.bars !== undefined) edits.bars = readMap(raw.bars, readCount);
  if (raw.lengths !== undefined) {
    edits.lengths = readList(raw.lengths, (item) => ({
      materialId: readText(item.materialId, BAD_EDITS),
      fileLengthMm: readLength(item.fileLengthMm),
      stockLengthMm: readLength(item.stockLengthMm),
    }));
  }
  if (raw.purchaseLengths !== undefined) {
    edits.purchaseLengths = readMap(raw.purchaseLengths, readLength);
  }
  const readSegmentQty = (item: Record<string, unknown>) => ({
    segmentSpecId: readText(item.segmentSpecId, BAD_EDITS),
    qty: readCount(item.qty),
  });
  if (raw.stockUse !== undefined) edits.stockUse = readList(raw.stockUse, readSegmentQty);
  if (raw.manualCut !== undefined) edits.manualCut = readList(raw.manualCut, readSegmentQty);
  return edits;
}
