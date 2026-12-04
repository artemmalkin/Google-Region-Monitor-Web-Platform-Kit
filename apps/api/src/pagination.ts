import { z } from "zod";
import { input } from "./inputs";

export const pageSize = 25;
export function optionalOffset(value?: string) {
  return value === undefined
    ? undefined
    : input(z.coerce.number().int().min(0).max(10_000_000), value);
}
export function paging(offset: number | undefined, previousLimit?: number) {
  return {
    skip: offset,
    take: offset === undefined ? previousLimit : pageSize + 1,
  };
}
export function pageResult<T>(items: T[], offset: number) {
  return {
    items: items.slice(0, pageSize),
    nextOffset: items.length > pageSize ? offset + pageSize : null,
  };
}
