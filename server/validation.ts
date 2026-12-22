import { BadRequestException, NotFoundException } from '@nestjs/common';
import { z } from 'zod';

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new BadRequestException(result.error.issues.map((issue) =>
      [issue.path.join('.'), issue.message].filter(Boolean).join(': ')).join('; '));
  }
  return result.data;
}

export function found<T>(row: T | undefined, label: string): T {
  if (!row) throw new NotFoundException(`${label} not found.`);
  return row;
}

export const id = z.uuid();
export const date = z.iso.date();
export const version = z.number().int().min(0).max(2147483646);
export const text = (max: number) => z.string().trim().max(max);
export const required = (max: number) => text(max).min(1);
